import { readdirSync, readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { LinuxProcesses, type ProcRow, descendantsOf, parsePs, procRefFor, readProcessTable, runTool, runToolChecked, windowsNetstat } from "./attribution.js";
import { decodeProcAddress } from "./host.js";
import { CONNECTED, parseNetstatSockets, type RemoteSocket, type SocketFamily, splitEndpoint } from "./netstat.js";

export { decodeProcAddress };
import type { DirectEvent } from "./types.js";

/**
 * Bypass detection: which connections did NOT go through earwig?
 *
 * A proxy only sees programs that honour the proxy settings. Without root, a
 * user may still list the sockets of their own processes, so earwig looks at
 * regular intervals at the TCP connections of the wrapped command and its
 * descendants, and reports every one that does not end at earwig. It learns the
 * remote address and the process, not the host name, and cannot block anything.
 * UDP, and so DNS and QUIC, is not looked at.
 *
 * It is a sample, not a trace: without root there is no event to subscribe to.
 *   - macOS: `netstat` names the process that used each connection last, and for
 *     half a minute goes on listing those that this side closed first. Missed are
 *     connections that were over between two looks and that the other side closed
 *     or either side cut off, and those of a child that ended before its place in
 *     the process tree was known. Where `netstat` says too little, `lsof` is used.
 *   - Linux and Windows: the system forgets the owner of a connection as soon as
 *     it is closed, so only what is open at the moment of a look is found.
 *
 * Connections the command accepted are left out. `netstat` on macOS says which
 * they are; elsewhere `DirectionFilter` finds them.
 */

export function isLoopback(address: string): boolean {
  return address === "::1" || /^127\./.test(address);
}

/** The states of `CONNECTED` in which a process can still hold the socket, as Linux writes them: ESTABLISHED, FIN_WAIT1, FIN_WAIT2, CLOSE_WAIT. */
const CONNECTED_CODES = new Set(["01", "04", "05", "08"]);

/** A listening socket. `address` is `*`, `0.0.0.0` or `::` when it is bound to every address. */
interface Listener {
  family?: SocketFamily;
  address: string;
  port: number;
}

interface SocketTable<T> {
  listening: Listener[];
  established: T;
}

type Connection = Omit<RemoteSocket, "pid">;

/**
 * True when a listener could have accepted this connection. The kind of socket
 * matters: a dual-stack listener is handed an IPv6 socket even for an IPv4
 * client, so an IPv4 socket on the same port is somebody else's connection.
 */
function covers(listening: readonly Listener[], socket: Connection): boolean {
  return listening.some(
    (l) =>
      l.port === socket.localPort &&
      (l.family === undefined || socket.family === undefined || l.family === socket.family) &&
      (l.address === "*" || l.address === "::" || l.address === "0.0.0.0" || l.address === socket.local),
  );
}

/**
 * Separates connections a process made from those it accepted, which have a
 * listener on their local end. The listener may close first, so an accepted
 * connection is remembered while it stays in the table, by the system's own name
 * for the socket where there is one: a later connection between the same two ends
 * is judged afresh. A listener that closes before the first look is not noticed.
 */
export class DirectionFilter {
  private accepted = new Set<string>();

  /** The connections that were made. Call once per look, with everything it saw, but not for a look that failed: an empty list forgets what was accepted. */
  outbound<T extends Connection>(listening: readonly Listener[], established: readonly T[]): T[] {
    const present = new Set<string>();
    const made: T[] = [];
    for (const socket of established) {
      const key = `${socket.family ?? ""}|${socket.id ?? ""}|${socket.local}|${socket.localPort}|${socket.remote}|${socket.port}`;
      present.add(key);
      if (this.accepted.has(key) || covers(listening, socket)) this.accepted.add(key);
      else made.push(socket);
    }
    for (const key of this.accepted) if (!present.has(key)) this.accepted.delete(key);
    return made;
  }
}

/** Parses `lsof -nP -iTCP -FpftdnT` output. One file is `f12`, `tIPv6` (kind of socket), `d0xd635602221d39efe` (kernel address), `n*:50660`, `TST=LISTEN`, each on its own line. */
export function parseLsofSockets(output: string): SocketTable<RemoteSocket[]> {
  const table: SocketTable<RemoteSocket[]> = { listening: [], established: [] };
  let pid = 0;
  let family: SocketFamily | undefined;
  let id: string | undefined;
  let name: string | undefined;
  const flush = (state?: string) => {
    if (name === undefined || !pid) return;
    // n192.168.0.18:62275->1.1.1.1:443 is a connection; n*:8080 is a listener.
    const [localText, remoteText] = name.split("->");
    const local = splitEndpoint(localText ?? "");
    name = undefined;
    if (!local) return;
    if (remoteText === undefined) {
      if (state === undefined || state === "LISTEN") table.listening.push({ ...(family ? { family } : {}), address: local.address ?? "*", port: local.port });
      return;
    }
    const remote = splitEndpoint(remoteText);
    if (local.address && remote?.address && (state === undefined || CONNECTED.has(state))) {
      table.established.push({ pid, ...(family ? { family } : {}), ...(id ? { id } : {}), local: local.address, localPort: local.port, remote: remote.address, port: remote.port });
    }
  };
  const nextFile = () => {
    flush();
    family = undefined;
    id = undefined;
  };
  for (const line of output.split("\n")) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      nextFile();
      pid = Number(value);
    } else if (tag === "f") nextFile();
    else if (tag === "t") family = value === "IPv4" ? 4 : value === "IPv6" ? 6 : undefined;
    else if (tag === "d") id = value;
    else if (tag === "n") {
      flush();
      name = value;
    } else if (tag === "T" && value.startsWith("ST=")) flush(value.slice(3));
  }
  flush();
  return table;
}

/** An IPv4 connection accepted by a dual-stack listener is in tcp6 (`family` 6), with IPv4-mapped addresses. Connections are keyed by socket inode. */
export function parseProcNetSockets(text: string, family: SocketFamily, littleEndian?: boolean): SocketTable<Map<string, Connection>> {
  const table: SocketTable<Map<string, Connection>> = { listening: [], established: new Map() };
  for (const line of text.split("\n")) {
    if (line.includes(" 06 ")) continue; // TIME_WAIT: closed up to a minute ago. There can be thousands.
    const fields = line.trim().split(/\s+/);
    const localField = fields[1];
    const remoteField = fields[2];
    const state = fields[3];
    const inode = fields[9];
    if (!localField || !remoteField || !state) continue;
    const localPort = parseInt(localField.slice(localField.lastIndexOf(":") + 1), 16);
    const local = decodeProcAddress(localField.slice(0, localField.lastIndexOf(":")), littleEndian);
    if (!(localPort > 0) || !local) continue;
    if (state === "0A") table.listening.push({ family, address: local, port: localPort }); // TCP_LISTEN
    if (!CONNECTED_CODES.has(state) || !inode || inode === "0") continue; // Without an inode nobody holds it any more.
    const colon = remoteField.lastIndexOf(":");
    const remote = decodeProcAddress(remoteField.slice(0, colon), littleEndian);
    const port = parseInt(remoteField.slice(colon + 1), 16);
    if (remote && port > 0) table.established.set(inode, { family, id: inode, local, localPort, remote, port });
  }
  return table;
}

/**
 * `netstat -ano` on Windows, by columns: the names of the states are in the
 * language of the system, but the other end of a listener has port 0. A socket
 * that accepts IPv4 and IPv6 is listed once for each, and what it accepts under
 * the kind it came by. Undefined when there is no row at all.
 */
export function parseWindowsNetstat(output: string): SocketTable<RemoteSocket[]> | undefined {
  const table: SocketTable<RemoteSocket[]> = { listening: [], established: [] };
  let rows = 0;
  for (const line of output.split("\n")) {
    const match = /^\s*TCP\s+(\S+)\s+(\S+)\s+(?:(.*\S)\s+)?(\d+)\s*$/.exec(line);
    if (!match) continue;
    rows += 1;
    const [, localText = "", remoteText = "", state = "", pid] = match;
    const local = splitEndpoint(localText.replace(/%[^\]]*/, ""));
    if (!local) continue;
    const family = localText.startsWith("[") ? 6 : 4;
    if (remoteText.endsWith(":0")) {
      table.listening.push({ family, address: local.address ?? "*", port: local.port });
      continue;
    }
    const remote = splitEndpoint(remoteText.replace(/%[^\]]*/, ""));
    // No owner: it is closed. SYN is the same word in every language: not a connection yet.
    if (Number(pid) === 0 || /^SYN/i.test(state) || !local.address || !remote?.address) continue;
    table.established.push({ family, pid: Number(pid), local: local.address, localPort: local.port, remote: remote.address, port: remote.port });
  }
  return rows ? table : undefined;
}

interface DirectWatcherOptions {
  /** Undefined where earwig has started no command, and is told whom to look at with `join`. */
  rootPid: () => number | undefined;
  /** What to call the wrapped command when it ended before the process table was read. */
  rootLabel?: string;
  /** Connections to this port on 127.0.0.1 are the ones that did go through earwig. */
  proxyPort: () => number;
  emit: (event: DirectEvent) => void;
  /** Milliseconds since the session started. */
  now: () => number;
  /** Milliseconds between two looks. By default often at first, then as often as is cheap. */
  intervalMs?: number;
  /** Off by default: local dev servers and MCP servers are not egress. */
  includeLoopback?: boolean;
  /** On by default. The process tree is read either way, to know whose sockets to look at. */
  attribution?: boolean;
  /** Where Linux lists the sockets, when the command has a network of its own. */
  netDir?: string;
  selfPid?: number;
  platform?: NodeJS.Platform;
}

export function directScanSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

const FIRST_LOOK_MS = 50;
/** A program that ignores the proxy usually shows it soon after it starts. */
const YOUNG_MS = 5000;
const YOUNG_PAUSE_MS = 100;
/** As often as is cheap: `netstat` takes a few milliseconds on macOS and more on Windows, the same list on Linux less than one. */
const PAUSE_MS: Partial<Record<NodeJS.Platform, number>> = { darwin: 250, win32: 500, linux: 250 };
/** Sessions that earwig is attached to can be open all day. While they connect to nothing and start nothing, this is often enough. */
const IDLE_AFTER_MS = 30_000;
const IDLE_PAUSE_MS = 3000;
/** A connection that a session was still opening when it joined is not in the list yet. */
const SETTLED_MS = 500;
/** Claude Code was seen to take longer than this to go by changed settings. */
const LET_GO_MS = 300;

/** Who belongs to the wrapped command, or to one of several sessions (the roots). Ended processes are remembered: a connection can be listed for longer than its owner lives. */
export class ProcessFamily {
  /** The process table is read at least this often, to know a process before it connects. */
  static readonly REFRESH_MS = 1000;
  /** How long an ended process is remembered. Process ids are used again only after tens of thousands of others, except on Windows: see `ended`. */
  static readonly FORGET_MS = 60_000;

  /** Members, ended ones included, with what the process table last said about them. */
  readonly rows = new Map<number, ProcRow>();
  private readonly lastAlive = new Map<number, number>();
  private strangers = new Set<number>();
  /** Ids that were a member's and are another process's by now. */
  private readonly passedOn = new Set<number>();
  /** Windows only: members that the process table did not have any more. */
  private readonly gone = new Set<number>();
  private updatedAt = -Infinity;
  /** Whether any member still ran when the process table was read last. */
  alive = false;

  /** Windows is different: a process still names its parent when that has ended, and the id of one that has ended is soon another's. */
  constructor(
    private readonly clock: () => number = () => performance.now(),
    private readonly windows = false,
  ) {}

  has(pid: number, roots: readonly number[]): boolean {
    return this.rows.has(pid) || (roots.includes(pid) && !this.passedOn.has(pid));
  }

  /** Windows: this member had ended before, and a connection there always belongs to a running process, so whoever has one by this id is another. */
  ended(pid: number): boolean {
    return this.gone.has(pid);
  }

  /** The roots are included even before they were seen. */
  members(roots: readonly number[]): Pick<ProcRow, "pid" | "born">[] {
    return [...roots.filter((pid) => !this.rows.has(pid) && this.has(pid, roots)).map((pid) => ({ pid })), ...this.rows.values()];
  }

  needsUpdate(pids: readonly number[], roots: readonly number[]): boolean {
    return this.clock() - this.updatedAt >= ProcessFamily.REFRESH_MS || pids.some((pid) => (this.has(pid, roots) ? this.windows : !this.strangers.has(pid)));
  }

  /** Makes this process a root: who was a stranger until now can be one of its children. */
  rooted(pid: number): void {
    this.passedOn.delete(pid);
    this.gone.delete(pid);
    this.rows.delete(pid); // It may be another process than the member that had this number.
    this.updatedAt = -Infinity;
  }

  /** Says whether there is a new member. `asked` are processes that are judged by this table even if they are no longer in it. */
  update(table: ReadonlyMap<number, ProcRow>, roots: readonly number[], selfPid: number, asked: readonly number[] = []): boolean {
    const now = this.clock();
    this.updatedAt = now;
    for (const [pid, at] of this.lastAlive) {
      if (now - at < ProcessFamily.FORGET_MS) continue;
      this.lastAlive.delete(pid);
      this.rows.delete(pid);
    }
    // Where the start time is known, an id that is in use again is not mistaken for the member that had it.
    for (const [pid, { born }] of this.rows) {
      const current = table.get(pid);
      if (!born || !current?.born || current.born === born) continue;
      this.rows.delete(pid);
      this.passedOn.add(pid);
    }
    const children = new Map<number, number[]>();
    for (const row of table.values()) {
      const siblings = children.get(row.ppid);
      if (siblings) siblings.push(row.pid);
      else children.set(row.ppid, [row.pid]);
    }
    // From every member that still runs, not only from the roots: a child stays one when its parent ends.
    const known = this.members(roots).map(({ pid }) => pid);
    const queue = known.filter((pid) => table.has(pid));
    if (this.windows) queue.push(...known.flatMap((pid) => this.orphansOf(pid, table, children)));
    const alive = new Set<number>();
    let grew = false;
    for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
      if (alive.has(pid) || pid === selfPid) continue;
      alive.add(pid);
      this.gone.delete(pid);
      grew ||= !this.rows.has(pid);
      this.rows.set(pid, table.get(pid) as ProcRow);
      this.lastAlive.set(pid, now);
      queue.push(...(children.get(pid) ?? []));
    }
    // An unknown process that has already ended cannot be placed any more; asking again would not help.
    this.strangers = new Set([...table.keys(), ...asked].filter((pid) => !this.rows.has(pid) && !roots.includes(pid)));
    this.alive = alive.size > 0;
    return grew;
  }

  /**
   * The children of a member that is not in the table any more. Whoever names it
   * as the parent but is older had an earlier process of that id for one, and
   * whoever comes after the first table without it has a later one.
   */
  private orphansOf(pid: number, table: ReadonlyMap<number, ProcRow>, children: ReadonlyMap<number, number[]>): number[] {
    if (table.has(pid) || this.gone.has(pid)) return [];
    this.gone.add(pid);
    const born = this.rows.get(pid)?.born ?? 0;
    return (children.get(pid) ?? []).filter((child) => (table.get(child)?.born || born) >= born);
  }
}

/** Reports the connections that bypass the proxy, of the wrapped command's process tree or of the sessions that joined. */
export class DirectWatcher {
  private readonly options: Required<Omit<DirectWatcherOptions, "intervalMs" | "rootLabel">> & Pick<DirectWatcherOptions, "intervalMs" | "rootLabel">;
  /** Process, address and port of everything already written. The same three again are no new event. */
  private readonly seen = new Set<string>();
  private readonly direction = new DirectionFilter();
  /** Sessions that earwig did not start: when each came, and whether there was a look since. */
  private readonly joined = new Map<number, { at: number; looked: boolean }>();
  /** The connections of their own that they had by then. */
  private readonly before = new Set<string>();
  private activeAt = 0;
  /** Linux only. */
  private readonly processes = new LinuxProcesses();
  /** Passes under way, so that stop() can wait for all of them. */
  private readonly passes = new Set<Promise<void>>();
  private readonly family: ProcessFamily;
  private timer: NodeJS.Timeout | undefined;
  private startedAt = 0;
  private ending = false;
  private stopped = false;
  private finishing: Promise<void> | undefined;
  /** Whether the system lists connections of ended processes; assumed on macOS until a look says otherwise. */
  private listsClosed: boolean;
  /** Looks that saw the sockets, and attempts that could not (no `lsof`, a sandbox, a timeout). */
  looks = 0;
  looksFailed = 0;

  constructor(options: DirectWatcherOptions) {
    this.options = { includeLoopback: false, attribution: true, selfPid: process.pid, platform: process.platform, ...options, netDir: options.netDir ?? "/proc/net" };
    this.listsClosed = this.options.platform === "darwin";
    this.family = new ProcessFamily(undefined, this.options.platform === "win32");
  }

  get supported(): boolean {
    return directScanSupported(this.options.platform);
  }

  get members(): Pick<ProcRow, "pid" | "born">[] {
    return this.family.members(this.roots());
  }

  private roots(): number[] {
    const rootPid = this.options.rootPid();
    return rootPid === undefined ? [...this.joined.keys()] : [rootPid];
  }

  /**
   * From now on, looks at a session that earwig did not start and at what descends
   * from it. Call this again whenever it does something. Connections that the
   * process itself holds by now are counted, not reported: Claude Code opens one
   * as it starts, before it reads its settings. Those of programs it has started
   * are reported, because they will not learn of the proxy any more.
   */
  join(pid: number): void {
    const now = performance.now();
    const idle = now - this.activeAt > IDLE_AFTER_MS;
    this.activeAt = now;
    if (!this.joined.has(pid)) {
      this.joined.set(pid, { at: now, looked: false });
      this.family.rooted(pid);
      this.startedAt = now;
    } else if (!idle) return;
    // A look that is under way is followed by the next in a moment.
    if (!this.timer || this.ending || this.passes.size) return;
    clearTimeout(this.timer);
    this.tick();
  }

  /** Drops sessions that have ended: their ids will be somebody else's one day, or are already. */
  private leave(table: ReadonlyMap<number, ProcRow>, roots: readonly number[]): void {
    for (const pid of roots) if (!table.has(pid) || !this.family.has(pid, roots)) this.joined.delete(pid);
  }

  /** How many connections were left out because a session had them before it joined. */
  get earlier(): number {
    return this.before.size;
  }

  /** Leaves those out. `sockets` are all that the process of a session has. */
  private withoutEarlier(sockets: readonly RemoteSocket[], roots: readonly number[]): RemoteSocket[] {
    const ends = (socket: RemoteSocket) => `${socket.pid}|${socket.local}|${socket.localPort}|${socket.remote}|${socket.port}`;
    for (const pid of roots) {
      const session = this.joined.get(pid);
      if (!session || (session.looked && performance.now() - session.at > SETTLED_MS)) continue;
      session.looked = true;
      for (const socket of sockets) if (socket.pid === pid && this.isNew(socket)) this.before.add(ends(socket));
    }
    return this.before.size ? sockets.filter((socket) => !this.before.has(ends(socket))) : [...sockets];
  }

  start(): void {
    if (!this.supported || this.timer) return;
    this.startedAt = performance.now();
    // The first look comes early, so a short session still gets one.
    this.timer = setTimeout(() => this.tick(), Math.min(FIRST_LOOK_MS, this.pause()));
  }

  private tick(): void {
    if (this.stopped) return;
    void this.sample()
      .catch(() => {})
      .finally(() => {
        if (!this.stopped && !this.ending) this.timer = setTimeout(() => this.tick(), this.pause());
      });
  }

  private pause(): number {
    if (this.options.intervalMs !== undefined) return this.options.intervalMs;
    const now = performance.now();
    if (now - this.startedAt < YOUNG_MS) return YOUNG_PAUSE_MS;
    if (this.options.rootPid() === undefined && now - this.activeAt > IDLE_AFTER_MS) return IDLE_PAUSE_MS;
    return PAUSE_MS[this.options.platform] ?? 1000;
  }

  /** For when the command has ended or the sessions are let go: takes a last look where that can still find something, then stops. */
  finish(): Promise<void> {
    return (this.finishing ??= this.lastLook());
  }

  private async lastLook(): Promise<void> {
    this.ending = true;
    clearTimeout(this.timer);
    const at = performance.now();
    // One look at a time: the last one builds on what the one under way finds out.
    await Promise.allSettled([...this.passes]);
    // Sessions that are let go connect directly before long, and that is no way around earwig.
    const inTime = this.options.rootPid() !== undefined || performance.now() - at < LET_GO_MS;
    // Sessions still run, so their connections are found on every system.
    if (this.timer && (this.listsClosed || this.options.rootPid() === undefined) && inTime) await this.sample().catch(() => {});
    await this.stop();
  }

  /** A pass that is under way still reports what it found: a connection that was seen is not dropped because the command ended meanwhile. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.allSettled([...this.passes]);
  }

  /** One pass. Public so that tests and callers can force a look at a known moment. Does nothing once stopped. */
  sample(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const pass = this.look().finally(() => this.passes.delete(pass));
    this.passes.add(pass);
    return pass;
  }

  private async look(): Promise<void> {
    const roots = this.roots();
    // What a session has started can go on without it.
    if (roots.length === 0 && !this.family.alive) return;
    if (this.options.platform === "darwin") {
      const listed = await runToolChecked("netstat", ["-anvl", "-p", "tcp"], 3000);
      const sockets = listed === undefined ? undefined : parseNetstatSockets(listed);
      this.listsClosed = sockets !== undefined;
      if (sockets) return this.lookAtList(sockets, roots);
    }
    if (this.options.platform === "win32") {
      const table = parseWindowsNetstat((await windowsNetstat()) ?? "");
      if (table) return this.lookAtList(this.direction.outbound(table.listening, table.established), roots);
      this.looksFailed += 1;
      return;
    }
    if (this.options.platform === "linux") return this.lookOnLinux(roots);
    // Command lines cost two more `ps` runs, so they are fetched only when there is something new to report.
    let table = parsePs(await runTool("ps", ["-axo", "pid=,ppid=,comm="], 2000), "");
    if (table.size === 0) {
      this.looksFailed += 1;
      return;
    }
    this.leave(table, roots);
    const tree = new Set(roots.filter((pid) => table.has(pid)).flatMap((pid) => [...descendantsOf(table, pid)]));
    if (tree.size === 0) return;
    tree.delete(this.options.selfPid);
    const found = await this.darwinSockets(tree);
    if (!found) {
      this.looksFailed += 1;
      return;
    }
    this.looks += 1;
    const sockets = this.withoutEarlier(found, roots).filter((socket) => this.isNew(socket));
    if (sockets.length === 0) return;
    const earlier = table;
    if (this.options.attribution) table = await readProcessTable("darwin");
    for (const socket of sockets) this.report(socket, table, earlier);
  }

  /** One pass over a list that names the owner of every connection on the machine. */
  private async lookAtList(sockets: readonly RemoteSocket[], roots: readonly number[]): Promise<void> {
    const candidates = this.withoutEarlier(sockets, roots).filter((socket) => this.isNew(socket));
    const pids = candidates.map((socket) => socket.pid);
    const windows = this.options.platform === "win32";
    const ended = new Set(pids.filter((pid) => this.family.ended(pid)));
    if (this.family.needsUpdate(pids, roots)) {
      const table = windows ? await readProcessTable("win32") : parsePs(await runTool("ps", ["-axo", "pid=,ppid=,comm="], 2000), "");
      if (table.size === 0) {
        this.looksFailed += 1;
        return;
      }
      if (this.family.update(table, roots, this.options.selfPid, pids)) this.activeAt = performance.now();
      this.leave(table, roots);
    }
    this.looks += 1;
    const ours = candidates.filter(({ pid }) => this.family.has(pid, roots) && !(ended.has(pid) && this.family.ended(pid)));
    if (ours.length === 0) return;
    // Command lines cost more to read, and only serve to name what was found. On Windows they are in the list already.
    const table = windows ? this.family.rows : this.options.attribution ? await readProcessTable("darwin") : new Map<number, ProcRow>();
    for (const socket of ours) this.report(socket, table, this.family.rows);
  }

  private key(socket: RemoteSocket): string {
    return `${socket.pid}|${socket.remote}|${socket.port}`;
  }

  private isNew(socket: RemoteSocket): boolean {
    return this.wanted(socket.remote, socket.port) && !this.seen.has(this.key(socket));
  }

  private wanted(remote: string, port: number): boolean {
    // The proxy listens on 127.0.0.1 only: the same port on another loopback address is some other service.
    if (remote === "127.0.0.1" && port === this.options.proxyPort()) return false;
    return this.options.includeLoopback || !isLoopback(remote);
  }

  /** Where the parent chain begins: at the command, or at the session that the process belongs to. */
  private rootOf(pid: number, table: ReadonlyMap<number, ProcRow>): number | undefined {
    const rootPid = this.options.rootPid();
    if (rootPid !== undefined) return rootPid;
    let current: number | undefined = pid;
    for (let depth = 0; current !== undefined && depth < 32; depth++) {
      if (this.joined.has(current)) return current;
      current = table.get(current)?.ppid;
    }
    return undefined;
  }

  private report(socket: RemoteSocket, table: ReadonlyMap<number, ProcRow>, earlier: ReadonlyMap<number, ProcRow>): void {
    if (!this.isNew(socket)) return;
    const event: DirectEvent = { type: "direct", t: this.options.now(), remote: socket.remote, port: socket.port };
    // The process may have ended since the sockets were listed; the earlier, plainer table still names it.
    const { rootLabel } = this.options;
    const rootPid = this.options.rootPid();
    const named = () => procRefFor(socket.pid, this.rootOf(socket.pid, table), table) ?? procRefFor(socket.pid, this.rootOf(socket.pid, earlier), earlier);
    const unread = () => (rootPid !== undefined && socket.pid === rootPid && rootLabel ? { pid: rootPid, label: rootLabel, chain: [rootLabel] } : undefined);
    const proc = this.options.attribution ? (named() ?? unread()) : undefined;
    if (proc) event.proc = proc;
    this.options.emit(event);
    // Marked only once it was written, so a failed write is tried again on the next pass.
    this.seen.add(this.key(socket));
    this.activeAt = performance.now();
  }

  /** Undefined when it was not possible to look, which is not the same as seeing no sockets. */
  private async darwinSockets(tree: ReadonlySet<number>): Promise<RemoteSocket[] | undefined> {
    if (tree.size === 0) return [];
    const output = await runToolChecked("lsof", ["-nP", "-iTCP", "-a", "-p", [...tree].join(","), "-FpftdnT"], 3000);
    if (output === undefined) return undefined;
    const { listening, established } = parseLsofSockets(output);
    return this.direction.outbound(listening, established).filter((socket) => tree.has(socket.pid));
  }

  /** Linux: the descriptors of the command's processes say which of all connections are theirs. */
  private async lookOnLinux(roots: readonly number[]): Promise<void> {
    const { rows } = this.processes;
    const refresh = () => this.processes.refresh().catch(() => rows.clear());
    // The first refresh takes long enough for a connection to come and go, so it is not done between the two steps below.
    if (rows.size === 0) await refresh();
    // In this order: whoever holds one of the connections is among the processes that are listed after it.
    const connections = await this.linuxConnections();
    await refresh();
    if (!connections || rows.size === 0) {
      this.looksFailed += 1;
      return;
    }
    const rootPid = this.options.rootPid();
    if (rootPid !== undefined && !rows.has(rootPid)) return;
    if (this.family.update(rows, roots, this.options.selfPid)) this.activeAt = performance.now();
    this.leave(rows, roots);
    this.looks += 1;
    const alive = [...this.family.rows.keys()].filter((pid) => rows.has(pid));
    const ours = this.withoutEarlier(await holdersOf(connections, alive), roots).filter((socket) => this.isNew(socket));
    if (ours.length === 0) return;
    const before = new Map(rows);
    await this.processes.readAgain(ours.map(({ pid }) => pid));
    for (const socket of ours) {
      // The id of a process that ended a moment ago can be another one's by now. The next look tells whose child that one is.
      if (rows.get(socket.pid)?.born === before.get(socket.pid)?.born) this.report(socket, rows, before);
    }
  }

  /** Every connection on the machine that was made and does not end at earwig. Undefined when it was not possible to look. */
  private async linuxConnections(): Promise<Array<Connection & { id: string }> | undefined> {
    const read = (path: string, optional: boolean) =>
      readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => (optional && error?.code === "ENOENT" ? "" : undefined));
    // tcp6 does not exist on a machine without IPv6; any other failure means that this look did not happen.
    const [tcp4, tcp6] = await Promise.all([read(`${this.options.netDir}/tcp`, false), read(`${this.options.netDir}/tcp6`, true)]);
    if (tcp4 === undefined || tcp6 === undefined) return undefined;
    const v4 = parseProcNetSockets(tcp4, 4);
    const v6 = parseProcNetSockets(tcp6, 6);
    // Everything goes through the filter, so that it remembers accepted connections; only then is the list cut down.
    return this.direction
      .outbound([...v4.listening, ...v6.listening], [...v4.established.values(), ...v6.established.values()])
      .filter((socket): socket is Connection & { id: string } => Boolean(socket.id) && this.wanted(socket.remote, socket.port));
  }
}

/**
 * Linux. Reading a descriptor takes microseconds, less than handing it to another
 * thread. There can be thousands, so the proxy gets its turn in between.
 */
async function holdersOf(connections: ReadonlyArray<Connection & { id: string }>, pids: readonly number[]): Promise<RemoteSocket[]> {
  if (connections.length === 0) return [];
  const byLink = new Map(connections.map((socket) => [`socket:[${socket.id}]`, socket]));
  const held: RemoteSocket[] = [];
  let read = 0;
  for (const pid of pids) {
    let fds: string[] = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue; // It has ended, or runs as another user.
    }
    for (const fd of fds) {
      if (++read % 200 === 0) await new Promise((resolve) => setImmediate(resolve));
      try {
        const socket = byLink.get(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (socket) held.push({ pid, ...socket });
      } catch {
        // Closed in the meantime.
      }
    }
  }
  return held;
}
