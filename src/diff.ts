import { CATEGORY_LABELS, formatBytes, lookedForDirect, painter, truncate } from "./report.js";
import type { HostSummary, SessionSummary } from "./summary.js";
import type { Category } from "./types.js";

export type Outcome = "reached" | "blocked" | "unreachable" | "unconfirmed";

/** One session's dealings with one host. */
interface HostSide {
  conns: number;
  up: number;
  down: number;
  outcome: Outcome;
  /** Labels of the processes that opened the connections, busiest first. */
  procs: string[];
}

interface HostDelta {
  host: string;
  category: Category;
  owner?: string;
  before?: HostSide;
  after?: HostSide;
}

interface SessionRef {
  id: string;
  command: string;
  startedAt: string;
  hosts: number;
  up: number;
  /** False when the recording has no end, so its numbers are incomplete. */
  finished: boolean;
}

interface SessionDiff {
  before: SessionRef;
  after: SessionRef;
  /** Tried in the later session only, whether reached or not. */
  added: HostDelta[];
  removed: HostDelta[];
  /** Another outcome, or bytes sent that moved by the factor and floor below. */
  changed: HostDelta[];
  same: HostDelta[];
  /** Connections around the proxy, as `address:port`. Not compared when either session did not look for them. */
  direct: { compared: boolean; added: string[]; removed: string[] };
}

/** A host counts as changed when at least this many times more, or fewer, bytes were sent … */
const CHANGE_FACTOR = 2;
/** … and the difference is at least this many bytes, so that a 40-byte host doubling is not news. */
export const CHANGE_FLOOR = 10_000;

function outcomeOf(host: HostSummary): Outcome {
  if (host.established > 0) return "reached";
  if (host.blocked === host.conns) return "blocked";
  if (host.failed === host.conns) return "unreachable";
  return "unconfirmed";
}

function sideOf(host: HostSummary): HostSide {
  const procs = Object.entries(host.procs)
    .sort((a, b) => b[1] - a[1])
    .map(([label]) => label);
  return { conns: host.conns, up: host.up, down: host.down, outcome: outcomeOf(host), procs };
}

function refOf(summary: SessionSummary): SessionRef {
  return { id: summary.id, command: summary.command, startedAt: summary.startedAt, hosts: summary.totals.hosts, up: summary.totals.up, finished: summary.finished };
}

function moved(before: HostSide, after: HostSide): boolean {
  if (before.outcome !== after.outcome) return true;
  const low = Math.min(before.up, after.up);
  const high = Math.max(before.up, after.up);
  return high - low >= CHANGE_FLOOR && high >= low * CHANGE_FACTOR;
}

function endpoint(remote: string, port: number): string {
  return remote.includes(":") ? `[${remote}]:${port}` : `${remote}:${port}`;
}

/** `before` and `after` are taken as given, whichever is older. */
export function diffSessions(before: SessionSummary, after: SessionSummary): SessionDiff {
  const earlier = new Map(before.hosts.map((host) => [host.host, host]));
  const later = new Map(after.hosts.map((host) => [host.host, host]));
  const diff: SessionDiff = { before: refOf(before), after: refOf(after), added: [], removed: [], changed: [], same: [], direct: { compared: lookedForDirect(before) && lookedForDirect(after), added: [], removed: [] } };
  // The later session's order (category, then bytes sent) is the reading order.
  for (const host of after.hosts) {
    const old = earlier.get(host.host);
    const delta: HostDelta = { host: host.host, category: host.category, ...(host.owner ? { owner: host.owner } : {}), after: sideOf(host) };
    if (!old) {
      diff.added.push(delta);
      continue;
    }
    delta.before = sideOf(old);
    (moved(delta.before, delta.after as HostSide) ? diff.changed : diff.same).push(delta);
  }
  for (const host of before.hosts) {
    if (later.has(host.host)) continue;
    diff.removed.push({ host: host.host, category: host.category, ...(host.owner ? { owner: host.owner } : {}), before: sideOf(host) });
  }
  if (!diff.direct.compared) return diff;
  const directBefore = new Set(before.direct.map((row) => endpoint(row.remote, row.port)));
  const directAfter = new Set(after.direct.map((row) => endpoint(row.remote, row.port)));
  diff.direct.added = [...directAfter].filter((address) => !directBefore.has(address));
  diff.direct.removed = [...directBefore].filter((address) => !directAfter.has(address));
  return diff;
}

function ratio(before: number, after: number): string {
  if (before === after) return "";
  if (before === 0 || after === 0) return "";
  const factor = after / before;
  return factor >= 1 ? `×${factor.toFixed(factor >= 10 ? 0 : 1)}` : `÷${(1 / factor).toFixed(1 / factor >= 10 ? 0 : 1)}`;
}

interface DiffRenderOptions {
  color?: boolean;
  width?: number;
}

export function renderDiff(diff: SessionDiff, options: DiffRenderOptions = {}): string {
  const paint = painter(options.color ?? false);
  const width = Math.max(72, options.width ?? 100);
  const lines: string[] = [""];
  const commands = diff.before.command === diff.after.command ? diff.after.command : `${diff.before.command} → ${diff.after.command}`;
  lines.push(`${paint.bold("earwig diff")} ${paint.dim("·")} ${commands}`);
  for (const [name, ref] of [["before", diff.before], ["after ", diff.after]] as const) {
    // The id already says when, in local time; a second clock in UTC beside it would only confuse.
    lines.push(paint.dim(`  ${name}  ${ref.id} · ${ref.hosts} ${ref.hosts === 1 ? "host" : "hosts"} · ${formatBytes(ref.up)} sent`));
  }

  const tag = (side: HostSide) => (side.outcome === "reached" ? "" : ` [${side.outcome}]`);
  const oneSided = [...diff.added, ...diff.removed];
  const categoryLabel = (d: HostDelta) => CATEGORY_LABELS[d.category] ?? CATEGORY_LABELS.unknown;
  const categoryWidth = oneSided.reduce((max, d) => Math.max(max, categoryLabel(d).length), 8);
  // Marker, host, category and bytes sent; the host and process columns share what is left.
  const fixed = 2 + 2 + 2 + categoryWidth + 2 + 11 + 2;
  const flexible = width - fixed;
  const widestHost = [...oneSided, ...diff.changed].reduce((max, d) => Math.max(max, d.host.length + tag((d.after ?? d.before) as HostSide).length), 20);
  const hostWidth = Math.max(24, Math.min(widestHost, Math.floor(flexible * 0.6)));
  const procWidth = Math.max(12, flexible - hostWidth);

  const section = (title: string, mark: string, rows: HostDelta[], color: (text: string) => string) => {
    if (rows.length === 0) return;
    lines.push("");
    lines.push(paint.dim(`  ${`${title} (${rows.length})`.padEnd(hostWidth + 2)}  ${"CATEGORY".padEnd(categoryWidth)}  ${"SENT".padStart(11)}  OPENED BY`));
    for (const row of rows) {
      const side = (row.after ?? row.before) as HostSide;
      const suffix = tag(side);
      const cell = (truncate(row.host, hostWidth - suffix.length) + suffix).padEnd(hostWidth);
      const label = categoryLabel(row).padEnd(categoryWidth);
      const procs = side.procs.length > 2 ? `${side.procs.slice(0, 2).join(", ")} +${side.procs.length - 2}` : side.procs.join(", ");
      lines.push(`  ${color(`${mark} ${cell}`)}  ${row.category === "unknown" ? paint.yellow(label) : label}  ${formatBytes(side.up).padStart(11)}  ${paint.dim(truncate(procs, procWidth))}`);
    }
  };
  section("NEW HOSTS", "+", diff.added, paint.yellow);
  // "Tried", not "contacted": a host that was blocked or unreachable before is listed here too.
  section("NO LONGER TRIED", "-", diff.removed, paint.dim);

  if (diff.changed.length > 0) {
    lines.push("");
    lines.push(paint.dim(`  ${`CHANGED (${diff.changed.length})`.padEnd(hostWidth + 2)}  ${"SENT BEFORE".padStart(11)}  ${"SENT AFTER".padStart(11)}`));
    for (const row of diff.changed) {
      const before = row.before as HostSide;
      const after = row.after as HostSide;
      const cell = truncate(row.host, hostWidth).padEnd(hostWidth);
      const note = before.outcome !== after.outcome ? `${before.outcome} → ${after.outcome}` : ratio(before.up, after.up);
      lines.push(`  ~ ${cell}  ${formatBytes(before.up).padStart(11)}  ${formatBytes(after.up).padStart(11)}  ${paint.dim(note)}`.trimEnd());
    }
  }

  for (const [title, mark, addresses] of [["WENT AROUND EARWIG, NEW", "+", diff.direct.added], ["WENT AROUND EARWIG BEFORE, NOT SEEN NOW", "-", diff.direct.removed]] as const) {
    if (addresses.length === 0) continue;
    lines.push("");
    lines.push(paint.dim(`  ${title} (${addresses.length})`));
    for (const address of addresses.slice(0, 12)) lines.push(`  ${mark === "+" ? paint.yellow(`+ ${address}`) : paint.dim(`- ${address}`)}`);
    if (addresses.length > 12) lines.push(paint.dim(`  … and ${addresses.length - 12} more`));
  }

  lines.push("");
  const nothing = diff.added.length + diff.removed.length + diff.changed.length + diff.direct.added.length + diff.direct.removed.length === 0;
  if (nothing) lines.push(`  No difference: the same ${diff.same.length} ${diff.same.length === 1 ? "host" : "hosts"}, the same outcomes, similar amounts sent.`);
  else if (diff.same.length > 0) lines.push(paint.dim(`  ${diff.same.length} other ${diff.same.length === 1 ? "host is" : "hosts are"} in both sessions with similar amounts sent.`));
  for (const [which, ref] of [["earlier", diff.before], ["later", diff.after]] as const) {
    if (!ref.finished) lines.push(paint.yellow(`  The ${which} session has no end: still running, or cut short. Its numbers are incomplete.`));
  }
  if (!diff.direct.compared) lines.push(paint.yellow("  Connections around earwig were not compared: one session did not look for them."));
  if (diff.before.command !== diff.after.command) lines.push(paint.yellow("  The sessions wrapped different commands; expect that to explain most of this."));
  lines.push(paint.dim(`  Changed: a different outcome, or ${CHANGE_FACTOR}× more or less sent and by ${formatBytes(CHANGE_FLOOR)} or more.`));
  lines.push(paint.dim("  Bytes received are not compared. Two runs always differ a little (caches, retries)."));
  lines.push("");
  return lines.join("\n");
}
