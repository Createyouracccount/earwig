import { isLoopbackHost } from "./host.js";
import { NOT_IN_LOCK } from "./policy.js";
import type { Session } from "./store.js";
import { CATEGORIES, type Category } from "./types.js";

/** Everything one session did with one host. */
export interface HostSummary {
  host: string;
  ports: number[];
  category: Category;
  alsoCarries?: Category[];
  owner?: string;
  /** Attempts: one per CONNECT tunnel and one per plaintext HTTP request. */
  conns: number;
  blocked: number;
  /** Attempts that were allowed but never reached the host (DNS failure, refusal, timeout). */
  failed: number;
  /** Attempts that a parent proxy answered with an error or not at all, so whether the host was reached is unknown. */
  unconfirmed: number;
  /** Attempts with evidence of a connection to the host. A plaintext request with no recorded end is in none of the four. */
  established: number;
  /** Attempts that were let through and have no recorded end: still open, or cut off with the recording. Their bytes are not in `up` and `down`. */
  pending: number;
  /** Attempts that were plaintext HTTP rather than a tunnel. */
  plaintext: number;
  /** Plaintext requests that left this machine: not blocked here, and not failed before a connection existed. */
  plaintextSent: number;
  up: number;
  down: number;
  firstT: number;
  lastT: number;
  /** Process label -> number of connections it opened. */
  procs: Record<string, number>;
  /** False when a lockfile exists and does not list this host. Absent when the user's own --block refused it every time: it stays out as expected. */
  locked?: boolean;
}

/** Everything one process did, across hosts. */
export interface ProcessSummary {
  label: string;
  /** Labels from the wrapped command down to this process. */
  chain: string[];
  /** How many ancestors separate it from the wrapped command (0 = the command itself). */
  depth: number;
  /** Connections this process opened itself; 0 for a parent that only started talkative children. */
  conns: number;
  /** How many separate processes (pids) share this label and place in the tree. */
  instances: number;
  up: number;
  hosts: string[];
}

/** A remote endpoint that a process under the wrapped command connected to without going through earwig. */
interface DirectSummary {
  remote: string;
  port: number;
  firstT: number;
  /** Process label -> number of separate processes seen holding such a connection. */
  procs: Record<string, number>;
}

/** Attempts to go around earwig that the system refused: one row per port, one per looked-up name, and one for lookups of unknown names. */
export interface RefusedSummary {
  kind: "connection" | "lookup";
  port?: number;
  host?: string;
  firstT: number;
  /** At least this many: the system leaves out repeats that follow each other closely. */
  count: number;
  /** Process label -> number of attempts reported. */
  procs: Record<string, number>;
}

/** Fields that SessionHeader and EndEvent have too are described there. */
export interface SessionSummary {
  id: string;
  command: string;
  startedAt: string;
  /** False when the recording has no end: the command is still running, or earwig was killed. */
  finished: boolean;
  directScan?: boolean;
  /** How often earwig looked for connections around the proxy, and how often it could not. */
  directLooks?: { done: number; failed: number };
  /** How many connections of its own Claude Code had by the time it came to an attached earwig, or just after. They are not in `direct`. */
  directEarlier?: number;
  /** Processes that the command started and that were still running at the end. What they did later is not recorded. */
  leftRunning?: number;
  enforced?: boolean;
  /** Only with `enforced`. */
  refused?: RefusedSummary[];
  refusalsIncomplete?: boolean;
  blockedCategories?: Category[];
  optedOut?: Category[];
  durationMs?: number;
  exitCode?: number | null;
  hosts: HostSummary[];
  /** Processes that opened connections, the wrapped command first, then its descendants. */
  processes: ProcessSummary[];
  /** Connections that went around the proxy, one row per remote address and port. */
  direct: DirectSummary[];
  /** `hosts` counts every host that was tried; `reached` only those with evidence of a connection. */
  totals: { hosts: number; reached: number; conns: number; blocked: number; failed: number; unconfirmed: number; pending: number; up: number; down: number; unknownHosts: number; newHosts: number; direct: number };
}

const UNATTRIBUTED = "(unattributed)";

/** An object with no prototype, for counts keyed by names from outside: `__proto__` would vanish from an ordinary object. */
function dictionary(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

const categoryRank = new Map<Category, number>(CATEGORIES.map((c, i) => [c, i]));

/** Folds a session's events into per-host rows, ordered by category and then by bytes sent. */
export function summarize(session: Session, isLocked?: (host: string) => boolean): SessionSummary {
  const byHost = new Map<string, HostSummary>();
  const byProcess = new Map<string, ProcessSummary>();
  const pidsByProcess = new Map<string, Set<number>>();
  const blockedByUser = new Map<string, number>();
  let lastT = 0;
  for (const open of session.opens) {
    const close = session.closes.get(open.id);
    // Every ancestor gets a node, even one that opened nothing itself, to show which parent started a talkative child.
    const chain = open.proc ? (open.proc.chain.length ? open.proc.chain : [open.proc.label]) : [UNATTRIBUTED];
    let leaf: ProcessSummary | undefined;
    let leafKey = "";
    for (let depth = 0; depth < chain.length; depth++) {
      leafKey = chain.slice(0, depth + 1).join("\u0000");
      leaf = byProcess.get(leafKey);
      if (!leaf) {
        leaf = { label: chain[depth] as string, chain: chain.slice(0, depth + 1), depth, conns: 0, instances: 0, up: 0, hosts: [] };
        byProcess.set(leafKey, leaf);
      }
    }
    if (leaf) {
      if (open.proc) {
        // Fifty short-lived `curl` runs share one row; the count keeps that visible.
        const pids = pidsByProcess.get(leafKey) ?? new Set<number>();
        pids.add(open.proc.pid);
        pidsByProcess.set(leafKey, pids);
        leaf.instances = pids.size;
      }
      leaf.conns += 1;
      leaf.up += close?.up ?? 0;
      if (!leaf.hosts.includes(open.host)) leaf.hosts.push(open.host);
    }
    let row = byHost.get(open.host);
    if (!row) {
      row = {
        host: open.host,
        ports: [],
        // A recording made by a newer earwig may use a category this one does not know.
        category: categoryRank.has(open.category) ? open.category : "unknown",
        ...(open.alsoCarries ? { alsoCarries: open.alsoCarries } : {}),
        owner: open.owner,
        conns: 0,
        blocked: 0,
        failed: 0,
        unconfirmed: 0,
        established: 0,
        pending: 0,
        plaintext: 0,
        plaintextSent: 0,
        up: 0,
        down: 0,
        firstT: open.t,
        lastT: open.t,
        procs: dictionary(),
      };
      // Loopback is not egress unless the user asked to have it treated so.
      if (isLocked) row.locked = isLocked(open.host) || (!session.header.proxyLocalhost && isLoopbackHost(open.host));
      byHost.set(open.host, row);
    }
    if (!row.ports.includes(open.port)) row.ports.push(open.port);
    row.conns += 1;
    if (open.action !== "block" && !close) row.pending += 1;
    if (open.action === "block" && open.rule !== NOT_IN_LOCK) blockedByUser.set(open.host, (blockedByUser.get(open.host) ?? 0) + 1);
    if (open.action === "block") row.blocked += 1;
    else if (close?.failed) row.failed += 1;
    else if (close?.unconfirmed) row.unconfirmed += 1;
    // With no close event (the log was cut short, or the session is still running) only a tunnel that
    // was dialed counts. A plaintext request is logged before it connects, so it proves nothing yet.
    else if (close || open.dialed) row.established += 1;
    if (open.scheme === "http") {
      row.plaintext += 1;
      // A request that a parent proxy turned away never reached the host, and was still sent in the clear.
      if (open.action !== "block" && close && (!close.failed || close.leftMachine)) row.plaintextSent += 1;
    }
    row.up += close?.up ?? 0;
    row.down += close?.down ?? 0;
    row.firstT = Math.min(row.firstT, open.t);
    row.lastT = Math.max(row.lastT, close?.t ?? open.t);
    const label = open.proc?.label ?? UNATTRIBUTED;
    row.procs[label] = (row.procs[label] ?? 0) + 1;
    lastT = Math.max(lastT, close?.t ?? open.t);
  }

  for (const row of byHost.values()) if (row.locked === false && blockedByUser.get(row.host) === row.conns) delete row.locked;

  const hosts = [...byHost.values()].sort(
    (a, b) =>
      (categoryRank.get(a.category) ?? 99) - (categoryRank.get(b.category) ?? 99) || b.up - a.up || a.host.localeCompare(b.host),
  );
  const sum = (pick: (h: HostSummary) => number) => hosts.reduce((total, h) => total + pick(h), 0);

  const byRemote = new Map<string, DirectSummary>();
  for (const event of session.directs) {
    const key = `${event.remote}|${event.port}`;
    let row = byRemote.get(key);
    if (!row) {
      row = { remote: event.remote, port: event.port, firstT: event.t, procs: dictionary() };
      byRemote.set(key, row);
    }
    row.firstT = Math.min(row.firstT, event.t);
    const label = event.proc?.label ?? UNATTRIBUTED;
    row.procs[label] = (row.procs[label] ?? 0) + 1;
    lastT = Math.max(lastT, event.t);
  }
  const direct = [...byRemote.values()].sort((a, b) => a.firstT - b.firstT || a.remote.localeCompare(b.remote) || a.port - b.port);

  const byTarget = new Map<string, RefusedSummary>();
  for (const event of session.refusals) {
    const key = `${event.kind}|${event.port ?? ""}|${event.host ?? ""}`;
    let row = byTarget.get(key);
    if (!row) {
      row = { kind: event.kind, ...(event.port ? { port: event.port } : {}), ...(event.host ? { host: event.host } : {}), firstT: event.t, count: 0, procs: dictionary() };
      byTarget.set(key, row);
    }
    row.count += event.count;
    const label = event.proc?.label ?? UNATTRIBUTED;
    row.procs[label] = (row.procs[label] ?? 0) + event.count;
    lastT = Math.max(lastT, event.t);
  }

  return {
    id: session.header.id,
    command: session.header.command,
    startedAt: session.header.startedAt,
    finished: session.end !== undefined,
    ...(session.header.directScan === undefined ? {} : { directScan: session.header.directScan }),
    ...(session.end?.looks === undefined ? {} : { directLooks: { done: session.end.looks, failed: session.end.looksFailed ?? 0 } }),
    ...(session.end?.earlier ? { directEarlier: session.end.earlier } : {}),
    ...(session.end?.leftRunning ? { leftRunning: session.end.leftRunning } : {}),
    ...(session.header.enforced ? { enforced: true, refused: [...byTarget.values()].sort((a, b) => b.count - a.count || a.firstT - b.firstT) } : {}),
    ...(session.end?.refusalsIncomplete ? { refusalsIncomplete: true } : {}),
    ...(session.header.blockedCategories ? { blockedCategories: session.header.blockedCategories } : {}),
    ...(session.header.optedOut ? { optedOut: session.header.optedOut } : {}),
    durationMs: session.end?.t ?? (session.opens.length || session.directs.length || session.refusals.length ? lastT : undefined),
    exitCode: session.end?.exitCode,
    hosts,
    // Keys are chains joined by NUL, the lowest character, so a plain sort puts each parent directly above its children.
    processes: [...byProcess.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, node]) => node),
    direct,
    totals: {
      direct: direct.length,
      hosts: hosts.length,
      reached: hosts.filter((h) => h.established > 0).length,
      conns: sum((h) => h.conns),
      blocked: sum((h) => h.blocked),
      failed: sum((h) => h.failed),
      unconfirmed: sum((h) => h.unconfirmed),
      pending: sum((h) => h.pending),
      up: sum((h) => h.up),
      down: sum((h) => h.down),
      unknownHosts: hosts.filter((h) => h.category === "unknown").length,
      newHosts: hosts.filter((h) => h.locked === false).length,
    },
  };
}
