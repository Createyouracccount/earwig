import { decodeProcAddress } from "./host.js";
import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { readFile, readdir, readlink } from "node:fs/promises";
import { basename } from "node:path";
import { parseNetstatSockets, type RemoteSocket } from "./netstat.js";
import type { ProcRef } from "./types.js";
import { readWindowsTable, systemTool } from "./windows.js";

/**
 * Process attribution: which process opened this connection?
 *
 * The proxy only sees a loopback source port. Without root, that port can
 * still be traced to a process:
 *   - macOS: `netstat` names the process that used each socket last, in two
 *     milliseconds. `lsof` names everybody who holds it, but takes fifty, so it
 *     is asked second;
 *   - Linux: /proc/net/tcp gives the socket's inode, and the owner is the
 *     process with an fd pointing at `socket:[inode]`;
 *   - Windows: `netstat` lists the owner of each socket.
 * The parent chain then tells the agent itself apart from what it started.
 */

export interface ProcRow {
  pid: number;
  ppid: number;
  exe: string;
  args: string[];
  /** True when `args` are real argv entries. Words split from a flat string (`ps` on macOS, a rewritten title) are not: a value with a space in it looks like two arguments there. */
  exact?: boolean;
  /** True when `exe` is the program's name and nothing else, so a space in it does not end it. */
  whole?: boolean;
  /** When it started, where the system says: in milliseconds since 1970 on Windows, in ticks since the machine started on Linux. */
  born?: number;
}

// Programs whose first argument says more than their own name does.
const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "python", "pypy", "ruby", "perl", "php", "java", "npx", "bunx", "uvx", "pipx", "tsx", "ts-node"]);
// Those of them whose first argument is a path. The others take the name of a package or a task, without spaces.
const SCRIPT_RUNNERS = new Set(["node", "nodejs", "python", "pypy", "ruby", "perl", "php", "java", "tsx", "ts-node"]);
// Programs whose subcommand is worth keeping, e.g. `git fetch`, `npm view`.
const MULTI_TOOLS = new Set(["npm", "pnpm", "yarn", "uv", "pip", "cargo", "go", "git", "gh", "docker", "brew"]);
// Subcommands that run a package, whose name is kept as well: `npm exec @scope/pkg`.
const PACKAGE_RUNNERS = new Set(["exec", "x", "dlx", "tool"]);
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "cmd", "powershell", "pwsh"]);
// Path segments that say nothing about what a program is.
const NOISE_SEGMENTS = new Set(["bin", "versions", "current", "libexec", "MacOS", "Contents"]);
const VERSION_LIKE = /^v?\d+(\.\d+)+([-+][\w.]+)?$/;

/** Program name from an executable path. Handles installs that name the file after its version. */
export function programName(exe: string, platform: NodeJS.Platform = process.platform): string {
  const segments = (platform === "win32" ? exe.replace(/\.(?:exe|com|bat|cmd)$/i, "").split(/[\\/]/) : exe.split("/")).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i] as string;
    if (VERSION_LIKE.test(segment) || NOISE_SEGMENTS.has(segment)) continue;
    return segment.replace(/\.app$/, "");
  }
  return basename(exe) || exe;
}

/** `python3.12`, `pip3`, Fedora's `node-24` and macOS's `Python` are looked up as `python`, `pip` and `node`. */
function toolFamily(name: string): string {
  return (name.replace(/-?[\d.]+$/, "") || name).toLowerCase();
}

// Flags known to take no separate value. Anything not listed might take the next
// token as its value (`--otp 123456`), so the label stops there. A missing flag
// costs a little detail, a wrong one could put a secret in a log.
const NO_VALUE_FLAGS: Record<string, readonly string[]> = {
  node: ["--enable-source-maps", "--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-deprecation", "--inspect", "--inspect-brk", "--watch", "--preserve-symlinks", "--experimental-strip-types", "--experimental-vm-modules"],
  python: ["-u", "-B", "-E", "-I", "-O", "-OO", "-s", "-S", "-v", "-q", "-b", "-d", "-i", "-x"],
  npx: ["-y", "--yes", "-q", "--quiet"],
  npm: ["-g", "--global", "-y", "--yes", "-q", "--quiet", "--silent", "--offline", "--prefer-offline", "--verbose"],
  uv: ["-q", "--quiet", "-v", "--verbose", "--offline", "--frozen", "--locked", "--no-cache"],
  cargo: ["-q", "--quiet", "-v", "--verbose", "--offline", "--frozen", "--locked"],
  git: ["--no-pager", "-p", "--paginate", "--bare"],
};
const FLAG_FAMILY: Record<string, string> = { nodejs: "node", pypy: "python", bunx: "npx", pnpm: "npm", yarn: "npm", uvx: "uv", pipx: "uv", pip: "uv" };
// Flags whose value is the name worth keeping: `python -m http.server`, `java -jar app.jar`.
const NAMING_FLAGS: Record<string, readonly string[]> = { python: ["-m"], pypy: ["-m"], java: ["-jar"] };

function takesNoValue(family: string, flag: string): boolean {
  if (flag === "--") return true;
  if (NAMING_FLAGS[family]?.includes(flag)) return true;
  return NO_VALUE_FLAGS[FLAG_FAMILY[family] ?? family]?.includes(flag) ?? false;
}

/** The program itself is in the option (`--eval=…`), so what follows is no script but a value for it. */
const CODE_FLAG = /^--(?:eval|print|exec|execute|run|command|code)=/;

function isSafeToken(token: string): boolean {
  // Arguments can carry prompts, URLs with credentials and secrets. Keep only
  // short tokens that look like a script, package or subcommand name.
  return token.length > 0 && token.length <= 64 && !token.startsWith("-") && !/[=:?&\s'"`$]/.test(token.replace(/^@/, ""));
}

/**
 * The name in an argument, or undefined when it may be something else. Only the
 * last part of a path is kept, because a folder can carry the name of a client.
 * A URL or a sentence can end in a slash and a word as well, so what is not
 * known to be a path has to look like a name before it is cut, too.
 */
function shortToken(token: string, isScript: boolean): string | undefined {
  if (/^[^/]*:/.test(token)) return undefined; // https://…, git@host:…, npm:…
  if (!isScript && !/^(~|\.{0,2}\/)/.test(token) && !isSafeToken(token)) return undefined;
  const name = !isScript && /^@[^/]+\/[^/]+$/.test(token) ? token : basename(token);
  return isSafeToken(name) ? name : undefined;
}

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

interface LabelOptions {
  /** Both as in `ProcRow`. */
  exact?: boolean;
  whole?: boolean;
  /** For tests: decides whether a path with spaces is a real executable. */
  isFile?: (path: string) => boolean;
}

/**
 * Splits a "command" with spaces in it, which is a real path ("/Applications/Some
 * App/bin/x") or a title that a program wrote over its own name ("npm view
 * left-pad"). The longest leading part that exists as a file is the program.
 */
function splitCommand(command: string, isFile: (path: string) => boolean): { program: string; rest: string[] } {
  const words = command.trim().split(/\s+/);
  if (command.startsWith("/")) {
    if (isFile(command)) return { program: command, rest: [] };
    for (let count = words.length - 1; count >= 1; count--) {
      const candidate = words.slice(0, count).join(" ");
      if (isFile(candidate)) return { program: candidate, rest: words.slice(count) };
    }
  }
  return { program: words[0] as string, rest: words.slice(1) };
}

/** The script whose path was split at the spaces in it: the longest run of words that names a file. When none does and more words follow, there is no telling where it ended. */
function scriptPath(words: readonly string[], isFile: (path: string) => boolean): string | undefined {
  const end = Math.min(words.length, 32);
  for (let count = end; count >= 1; count--) {
    const candidate = words.slice(0, count).join(" ");
    if (isFile(candidate)) return candidate;
  }
  return words.length === 1 || words[1]?.startsWith("-") ? words[0] : undefined;
}

/** A short label for a process: `curl`, `git fetch`, `npx @scope/pkg`. Never includes option values, except the name after a flag in `NAMING_FLAGS`. */
export function labelFor(exe: string, args: readonly string[], options: LabelOptions = {}): string {
  let exact = options.exact ?? true;
  let name = programName(exe);
  let rest = args;
  if (!options.whole && /\s/.test(exe)) {
    const split = splitCommand(exe, options.isFile ?? isExistingFile);
    name = programName(split.program);
    if (split.rest.length) {
      rest = [...split.rest, ...args];
      exact = false; // Words cut out of a title have no reliable boundaries.
    }
  }
  if (!name) return UNKNOWN_PROGRAM;
  if (SHELLS.has(name.toLowerCase())) return name;
  // One extra word at most: the script for an interpreter, the subcommand for a multi-tool.
  const family = toolFamily(name);
  const keep = INTERPRETERS.has(family) || MULTI_TOOLS.has(family) ? 1 : 0;
  const parts = [name];
  let afterSwitch = false;
  for (let i = 0; i < rest.length; i++) {
    let raw = rest[i] as string;
    // `npm exec <package>`: the package is the interesting part.
    const runsPackage = parts.length === 2 && PACKAGE_RUNNERS.has(parts[1] as string) && MULTI_TOOLS.has(family);
    if (parts.length > keep && !runsPackage) break;
    // Some parsers let a switch take an explicit value: `npm --yes false install`.
    if (afterSwitch && /^(true|false|null|undefined|yes|no|on|off|\d+)$/i.test(raw)) break;
    afterSwitch = false;
    if (raw.startsWith("-")) {
      if (takesNoValue(family, raw)) {
        afterSwitch = raw !== "--" && !NAMING_FLAGS[family]?.includes(raw);
        continue;
      }
      // Only a real argv entry holds all of `--flag=value`. In a flat command line the value may run on into the next word.
      if (exact && raw.startsWith("--") && raw.includes("=") && !(INTERPRETERS.has(family) && CODE_FLAG.test(raw))) continue;
      break;
    }
    if (!exact && raw.startsWith("/") && INTERPRETERS.has(family)) {
      const script = scriptPath(rest.slice(i), options.isFile ?? isExistingFile);
      if (script === undefined) break;
      raw = script;
    } else if (!exact && parts.length === 1 && SCRIPT_RUNNERS.has(family) && !NAMING_FLAGS[family]?.includes(rest[i - 1] ?? "") && !/\.[a-z]\w*$/i.test(raw) && rest[i + 1] && !rest[i + 1]?.startsWith("-")) {
      break; // `node My Tool/server.js`: where a relative path ends cannot be checked, and `My` is not the script.
    }
    const token = shortToken(raw, SCRIPT_RUNNERS.has(family) && !NAMING_FLAGS[family]?.includes(rest[i - 1] ?? ""));
    if (token === undefined) break;
    parts.push(token);
  }
  // Whoever started the process chose its name; keep it printable.
  return parts.join(" ").replace(/[^\x20-\x7e]/g, "?").slice(0, 80);
}

const labelOf = (row: ProcRow) => labelFor(row.exe, row.args, { exact: row.exact ?? false, whole: row.whole ?? false });

const DETACHED = "(detached)";
const UNKNOWN_PROGRAM = "(unknown)";

/** Labels from the root down to `pid`. A process that no longer descends from the root, such as a daemon it left behind, is filed under "(detached)". */
export function chainFor(pid: number, rootPid: number | undefined, table: ReadonlyMap<number, ProcRow>): string[] {
  const labels: string[] = [];
  let current: number | undefined = pid;
  let reachedRoot = false;
  for (let depth = 0; current !== undefined && current > 1 && depth < 32; depth++) {
    const row = table.get(current);
    if (!row) break;
    labels.push(labelOf(row));
    if (current === rootPid) {
      reachedRoot = true;
      break;
    }
    current = row.ppid;
  }
  if (reachedRoot) return labels.reverse();
  if (labels.length === 0) return [];
  return rootPid === undefined ? labels.slice(0, 1) : [DETACHED, labels[0] as string];
}

export const windowsNetstat = (...args: string[]) => runToolChecked(systemTool("netstat.exe"), ["-ano", ...args], 5000);

/** Cron on macOS runs with /usr/bin:/bin, and `netstat` and `lsof` are in /usr/sbin, so the usual folders are added to the search path. */
function toolOptions(timeoutMs: number) {
  // On Windows a tool gets a console of its own, or the Ctrl-C meant for the command would end it.
  if (process.platform === "win32") return { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true };
  const path = [process.env.PATH, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean).join(":");
  return { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PATH: path } };
}

/** Ctrl-C ends the tools that earwig has running as well, so a tool that ended that way is asked once more. */
function interrupted(error: { signal?: NodeJS.Signals | undefined } | null, again: boolean): boolean {
  return !again && (error?.signal === "SIGINT" || error?.signal === "SIGQUIT");
}

function run(command: string, args: string[], timeoutMs: number, again = false): Promise<string> {
  return new Promise((resolve) => {
    // The exit code is ignored: lsof exits non-zero when one of several filters matches nothing.
    try {
      execFile(command, args, toolOptions(timeoutMs), (error, stdout) => resolve(interrupted(error, again) ? run(command, args, timeoutMs, true) : (stdout ?? "")));
    } catch {
      resolve(""); // Starting the tool can be refused outright, for example in a sandbox.
    }
  });
}

/**
 * Parses `lsof -Fpcn` output into source port -> pids, for connections to the
 * proxy on 127.0.0.1 and without earwig's own sockets. The far end is checked
 * because an unrelated connection to another address can use the same local
 * port. A child inherits its parent's sockets, so there can be several owners.
 */
export function parseLsof(output: string, selfPid: number, proxyPort: number): Map<number, number[]> {
  const byPort = new Map<number, number[]>();
  const proxy = `127.0.0.1:${proxyPort}`;
  let pid = 0;
  for (const line of output.split("\n")) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") pid = Number(value);
    else if (tag === "n" && pid && pid !== selfPid) {
      // n127.0.0.1:54215->127.0.0.1:54213, the local end first.
      const [local = "", remote] = value.split("->");
      if (remote !== proxy) continue;
      const port = Number(local.slice(local.lastIndexOf(":") + 1));
      if (!Number.isInteger(port) || port <= 0) continue;
      const owners = byPort.get(port) ?? [];
      if (!owners.includes(pid)) owners.push(pid);
      byPort.set(port, owners);
    }
  }
  return byPort;
}

/** The same from `netstat -ano` on Windows, by columns, as its words are in the language of the system. */
export function parseNetstatOwners(output: string, selfPid: number, proxyPort: number): Map<number, number[]> {
  const byPort = new Map<number, number[]>();
  for (const line of output.split("\n")) {
    const match = /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:(\d+)\s.*?(\d+)\s*$/.exec(line);
    // A connection that is being closed has no owner any more, written as 0.
    if (!match || Number(match[2]) !== proxyPort || Number(match[3]) === selfPid || Number(match[3]) === 0) continue;
    byPort.set(Number(match[1]), [Number(match[3])]);
  }
  return byPort;
}

/** The same from the list that `netstat` gives on macOS, for these source ports only. */
export function ownersIn(sockets: readonly RemoteSocket[], ports: readonly number[], selfPid: number, proxyPort: number): Map<number, number[]> {
  const byPort = new Map<number, number[]>();
  for (const { pid, localPort, remote, port } of sockets) {
    if (ports.includes(localPort) && port === proxyPort && remote === "127.0.0.1" && pid > 0 && pid !== selfPid) byPort.set(localPort, [pid]);
  }
  return byPort;
}

/** Of several processes that hold one socket, the one that opened it: a child inherits sockets from its parent, not the reverse. */
export function openerOf(owners: readonly number[], table: ReadonlyMap<number, ProcRow>): number | undefined {
  const held = new Set(owners);
  return owners.find((pid) => {
    const seen = new Set<number>([pid]);
    for (let up = table.get(pid)?.ppid; up && !seen.has(up); up = table.get(up)?.ppid) {
      if (held.has(up)) return false;
      seen.add(up);
    }
    return true;
  });
}

/** Parses `ps -axo pid=,ppid=,comm=` joined with `ps -axo pid=,args=`. */
export function parsePs(commOutput: string, argsOutput: string): Map<number, ProcRow> {
  const argsByPid = new Map<number, string>();
  for (const line of argsOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) argsByPid.set(Number(match[1]), match[2] as string);
  }
  const table = new Map<number, ProcRow>();
  for (const line of commOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    // A process that is just ending is listed as `(curl)`, without a path or arguments.
    const exe = (match[3] as string).trim().replace(/^\((.+)\)$/, "$1");
    const full = argsByPid.get(pid) ?? "";
    // `comm` is the executable path with spaces intact, and `args` repeats it before the arguments.
    const rest = full.startsWith(exe) ? full.slice(exe.length) : full.replace(/^\S+/, "");
    table.set(pid, { pid, ppid: Number(match[2]), exe, args: rest.trim().split(/\s+/).filter(Boolean) });
  }
  return table;
}

/** The inode of the socket from `clientPort` to the proxy on 127.0.0.1. Ports alone are not enough: an unrelated connection can use the same two. */
export function findSocketInode(procNetTcp: string, clientPort: number, proxyPort: number, littleEndian?: boolean): string | undefined {
  // A closed connection stays in the list for a minute, so there can be thousands.
  const written = `:${clientPort.toString(16).toUpperCase().padStart(4, "0")} `;
  for (const line of procNetTcp.split("\n")) {
    if (!line.includes(written)) continue;
    const fields = line.trim().split(/\s+/);
    const local = fields[1];
    const remote = fields[2];
    const inode = fields[9];
    if (!local || !remote || !inode) continue;
    const localPort = parseInt(local.slice(local.lastIndexOf(":") + 1), 16);
    const remotePort = parseInt(remote.slice(remote.lastIndexOf(":") + 1), 16);
    if (localPort !== clientPort || remotePort !== proxyPort || inode === "0") continue;
    // Decoded in the machine's byte order; an IPv4-mapped address in tcp6 comes out as IPv4.
    if (decodeProcAddress(remote.slice(0, remote.lastIndexOf(":")), littleEndian) === "127.0.0.1") return inode;
  }
  return undefined;
}

/** Undefined when several UDP sockets share the port, as it could be any of them. */
export function findUdpInode(procNetUdp: string, port: number): string | undefined {
  const found = new Set(procNetUdp.split("\n").flatMap((line) => {
    const [, local, , , , , , , , inode] = line.trim().split(/\s+/);
    return local && inode && inode !== "0" && parseInt(local.slice(local.lastIndexOf(":") + 1), 16) === port ? [inode] : [];
  }));
  return found.size === 1 ? [...found][0] : undefined;
}

/** Runs at most `limit` tasks at a time, so a busy machine is not hit with thousands of reads at once. */
async function mapLimit<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await task(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function linuxProcRow(pid: number, stat: string, cmdline: string, exeLink: string | undefined): ProcRow {
  // The command name is in parentheses and may itself contain ")" or spaces.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ppid = Number(fields[1]);
  const born = Number(fields[19]);
  // Entries keep their positions: without an empty argv[0], the first argument,
  // perhaps an option with a value, would become the program name. Trailing
  // NULs are the terminator, or padding left by a rewritten title.
  const argv = cmdline ? cmdline.replace(/\0+$/, "").split("\0") : [];
  // argv[0] is preferred, as in `ps` on macOS: /proc/<pid>/exe follows symlinks, which turns `sh` into `dash`.
  const exe = argv[0] || exeLink || "";
  // With no program name to anchor them, the arguments say nothing safe.
  return { pid, ppid, exe, args: exe ? argv.slice(1) : [], exact: true, ...(born ? { born } : {}) };
}

/**
 * Linux: the processes of the machine, kept from one look to the next. Listing
 * their ids is cheap and reading them is not, so each is read when it is first
 * seen, and again when its parent has ended and it has got another. A new name
 * is not noticed, so use `readAgain` before a name is shown.
 */
export class LinuxProcesses {
  readonly rows = new Map<number, ProcRow>();
  /** All that were there at the last look, also those that could not be read. */
  private listed = new Set<number>();

  async refresh(): Promise<void> {
    const present = new Set<number>();
    for (const name of readdirSync("/proc")) if (/^\d+$/.test(name)) present.add(Number(name));
    // A parent that was never listed has not ended: /proc can be mounted so that it hides other users' processes.
    for (const [pid, { ppid }] of this.rows) if (!present.has(pid) || (this.listed.has(ppid) && !present.has(ppid))) this.rows.delete(pid);
    this.listed = present;
    await mapLimit([...present].filter((pid) => !this.rows.has(pid)), 32, async (pid) => {
      const row = await readLinuxRow(pid);
      if (row) this.rows.set(pid, row);
    });
  }

  /** Reads these processes and those above them anew. One that has ended keeps its row until the next `refresh`. */
  async readAgain(pids: readonly number[]): Promise<void> {
    const asked = new Set<number>([0]);
    for (let next = pids; next.length > 0; next = next.map((pid) => this.rows.get(pid)?.ppid ?? 0)) {
      next = [...new Set(next)].filter((pid) => !asked.has(pid));
      await mapLimit(next, 32, async (pid) => {
        asked.add(pid);
        const row = await readLinuxRow(pid);
        if (row) this.rows.set(pid, row);
      });
    }
  }
}

async function readLinuxTable(): Promise<Map<number, ProcRow>> {
  const table = new Map<number, ProcRow>();
  const names = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  await mapLimit(names, 32, async (name) => {
    const row = await readLinuxRow(Number(name));
    if (row) table.set(row.pid, row);
  });
  return table;
}

/** Undefined when the process exited while it was being read. */
async function readLinuxRow(pid: number): Promise<ProcRow | undefined> {
  try {
    const [stat, cmdline] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), readFile(`/proc/${pid}/cmdline`, "utf8")]);
    // Kernel threads and zombies have an empty command line, and a process can be started with an empty argv[0].
    const exeLink = cmdline && !cmdline.startsWith("\0") ? undefined : await readlink(`/proc/${pid}/exe`).catch(() => undefined);
    return linuxProcRow(pid, stat, cmdline, exeLink);
  } catch {
    return undefined;
  }
}

/** `table` with fresh rows for a process and its parents: since the snapshot, each can have become another program (`exec`). */
async function withFreshRows(table: ReadonlyMap<number, ProcRow>, pid: number): Promise<Map<number, ProcRow>> {
  const fresh = new Map(table);
  const seen = new Set<number>();
  for (let current = pid; current > 1 && !seen.has(current); ) {
    seen.add(current);
    const row = await readLinuxRow(current);
    if (row) fresh.set(current, row);
    current = fresh.get(current)?.ppid ?? 0;
  }
  return fresh;
}

export function descendantsOf(table: ReadonlyMap<number, ProcRow>, rootPid: number): Set<number> {
  const inTree = new Set<number>([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of table.values()) {
      if (!inTree.has(row.pid) && inTree.has(row.ppid)) {
        inTree.add(row.pid);
        grew = true;
      }
    }
  }
  return inTree;
}

function descendantsFirst(table: Map<number, ProcRow>, rootPid: number | undefined): number[] {
  const all = [...table.keys()];
  if (!rootPid) return all;
  const inTree = descendantsOf(table, rootPid);
  return [...all.filter((pid) => inTree.has(pid)), ...all.filter((pid) => !inTree.has(pid))];
}

export function readProcessTable(platform: NodeJS.Platform = process.platform): Promise<Map<number, ProcRow>> {
  if (platform === "linux") return readLinuxTable();
  if (platform === "win32") return readWindowsTable();
  return Promise.all([run("ps", ["-axo", "pid=,ppid=,comm="], 2000), run("ps", ["-axo", "pid=,args="], 2000)]).then(([comm, args]) => parsePs(comm, args));
}

/**
 * macOS: these processes and all their parents, read anew. `ps` takes one
 * millisecond for a few processes and thirty for all of them. `parents` holds
 * what earlier calls learned, so a whole chain can be asked for in one go. An
 * outdated entry only costs time, as every row returned is a new one.
 */
export async function readWithParents(pids: readonly number[], upTo: number | undefined, parents: Map<number, number>): Promise<Map<number, ProcRow>> {
  const table = new Map<number, ProcRow>();
  const asked = new Set<number>();
  for (;;) {
    const ask = new Set<number>();
    for (const start of pids) {
      let pid = start;
      for (let depth = 0; pid > 1 && depth < 32; depth++) {
        if (!table.has(pid)) {
          if (asked.has(pid)) break; // It has ended.
          ask.add(pid);
        }
        if (pid === upTo) break;
        pid = table.get(pid)?.ppid ?? parents.get(pid) ?? 0;
      }
    }
    if (ask.size === 0) return table;
    const list = [...ask].join(",");
    const [comm, args] = await Promise.all([run("ps", ["-o", "pid=,ppid=,comm=", "-p", list], 2000), run("ps", ["-o", "pid=,args=", "-p", list], 2000)]);
    for (const [pid, row] of parsePs(comm, args)) table.set(pid, row);
    for (const pid of ask) {
      asked.add(pid);
      const row = table.get(pid);
      if (row) parents.set(pid, row.ppid);
      else parents.delete(pid);
    }
  }
}

/** Returns what the tool printed, or an empty string if it could not run. */
export function runTool(command: string, args: string[], timeoutMs: number): Promise<string> {
  return run(command, args, timeoutMs);
}

/**
 * Like `runTool`, but `undefined` when the tool failed, so "nothing found" can be
 * told apart from "could not look". lsof exits with 1 and an empty stderr when a
 * filter matched nothing or a listed process has gone; that is an answer.
 */
export function runToolChecked(command: string, args: string[], timeoutMs: number, again = false): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(command, args, toolOptions(timeoutMs), (error, stdout, stderr) => {
        if (interrupted(error, again)) {
          resolve(runToolChecked(command, args, timeoutMs, true));
          return;
        }
        const answered = !error || (error.code === 1 && !error.killed && !error.signal && String(stderr ?? "") === "");
        resolve(answered ? (stdout ?? "") : undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
}

/** The Claude Code that a process belongs to, itself included. One that was started by another one is on its own. */
export function agentAbove(pid: number, table: ReadonlyMap<number, ProcRow>): number | undefined {
  let row = table.get(pid);
  for (let depth = 0; row && row.pid > 1 && depth < 32; depth++) {
    if (labelOf(row) === "claude") return row.pid;
    row = table.get(row.ppid);
  }
  return undefined;
}

export function procRefFor(pid: number, rootPid: number | undefined, table: ReadonlyMap<number, ProcRow>): ProcRef | undefined {
  const row = table.get(pid);
  if (!row) return undefined;
  return { pid, label: labelOf(row), chain: chainFor(pid, rootPid, table) };
}

async function holds(pid: number, inode: string): Promise<boolean> {
  const wanted = `socket:[${inode}]`;
  let fds: string[];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return false; // Another user's process, or it has exited.
  }
  // In slices, because a process can hold tens of thousands of descriptors.
  for (let i = 0; i < fds.length; i += 64) {
    const links = await Promise.all(fds.slice(i, i + 64).map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
    if (links.includes(wanted)) return true;
  }
  return false;
}

async function ownerOfInode(inode: string, table: Map<number, ProcRow>, rootPid: number | undefined, selfPid: number): Promise<number | undefined> {
  // Descendants of the wrapped command come first, so the usual case ends early.
  for (const pid of descendantsFirst(table, rootPid)) {
    if (pid === selfPid || !(await holds(pid, inode))) continue;
    // A child inherits its parent's sockets, so a parent that has it too is the one that opened it.
    let owner = pid;
    const seen = new Set<number>([pid]);
    for (let up = table.get(pid)?.ppid; up && up > 1 && up !== selfPid && !seen.has(up); up = table.get(up)?.ppid) {
      seen.add(up);
      if (await holds(up, inode)) owner = up;
    }
    return owner;
  }
  return undefined;
}

interface AttributorOptions {
  /** Pid of the wrapped command, once it has started. */
  rootPid: () => number | undefined;
  proxyPort: () => number;
  /** Where Linux lists the sockets, when the command has a network of its own. */
  netDir?: string;
  /** For sessions that earwig did not start: chains begin at the agent, and this is told its process id. */
  onAgent?: (pid: number) => void;
  selfPid?: number;
  platform?: NodeJS.Platform;
}

/** Remembered parents only save time, so a long session may forget them all now and then. */
const MAX_PARENTS = 5000;

/** Resolves client source ports to processes. */
export class Attributor {
  private readonly options: Required<Omit<AttributorOptions, "onAgent">> & Pick<AttributorOptions, "onAgent">;
  private pending = new Map<number, Array<(ref: ProcRef | undefined) => void>>();
  private timer: NodeJS.Timeout | undefined;
  private looking = false;
  /** macOS: the parent of every process that was asked about. */
  private readonly parents = new Map<number, number>();
  private tableCache: { at: number; table: Promise<Map<number, ProcRow>> } | undefined;

  constructor(options: AttributorOptions) {
    this.options = { selfPid: process.pid, platform: process.platform, ...options, netDir: options.netDir ?? "/proc/net" };
  }

  get supported(): boolean {
    return ["darwin", "linux", "win32"].includes(this.options.platform);
  }

  lookup(clientPort: number): Promise<ProcRef | undefined> {
    if (!this.supported) return Promise.resolve(undefined);
    if (this.options.platform === "linux") return this.lookupLinux(clientPort);
    return new Promise((resolve) => {
      const waiters = this.pending.get(clientPort) ?? [];
      waiters.push(resolve);
      this.pending.set(clientPort, waiters);
      if (this.options.platform === "darwin") void this.flushAll();
      // A short delay lets a burst of connections share one run of netstat, which is slow on Windows.
      else this.timer ??= setTimeout(() => void this.flush(), 4);
    });
  }

  /** macOS: a look is short, so the next one starts when it is over, with everybody who has come in the meantime. */
  private async flushAll(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    while (this.pending.size) await this.flush();
    this.looking = false;
  }

  private lookupLinux(clientPort: number): Promise<ProcRef | undefined> {
    const { netDir, proxyPort } = this.options;
    const port = proxyPort();
    return this.ownerOf(async () => {
      const inode = findSocketInode(await readFile(`${netDir}/tcp`, "utf8"), clientPort, port);
      // Without IPv6 the file does not exist.
      return inode ?? findSocketInode(await readFile(`${netDir}/tcp6`, "utf8").catch(() => ""), clientPort, port);
    });
  }

  /** Linux only: the process that sent a datagram from this port. */
  lookupSender(port: number): Promise<ProcRef | undefined> {
    const { netDir } = this.options;
    return this.ownerOf(async () => findUdpInode((await Promise.all([readFile(`${netDir}/udp`, "utf8"), readFile(`${netDir}/udp6`, "utf8").catch(() => "")])).join("\n"), port));
  }

  private async ownerOf(find: () => Promise<string | undefined>): Promise<ProcRef | undefined> {
    try {
      const inode = await find();
      if (!inode) return undefined;
      const rootPid = this.options.rootPid();
      let table = await this.table(readLinuxTable);
      let pid = await ownerOfInode(inode, table, rootPid, this.options.selfPid);
      if (!pid) {
        // The owner may be younger than the cached snapshot.
        this.tableCache = undefined;
        table = await this.table(readLinuxTable);
        pid = await ownerOfInode(inode, table, rootPid, this.options.selfPid);
      }
      return pid ? this.refFor(pid, await withFreshRows(table, pid)) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Linux: the process table, shared by lookups within a quarter of a second of each other. */
  private table(read: () => Promise<Map<number, ProcRow>>): Promise<Map<number, ProcRow>> {
    const now = Date.now();
    if (!this.tableCache || now - this.tableCache.at > 250) this.tableCache = { at: now, table: read() };
    return this.tableCache.table;
  }

  /** macOS and Windows: answers everybody who waits, with one look at the system. */
  private async flush(): Promise<void> {
    this.timer = undefined;
    const batch = this.pending;
    this.pending = new Map();
    let pidByPort = new Map<number, number[]>();
    let table = new Map<number, ProcRow>();
    try {
      // Read before the tools run: the answer is about the proxy as it was when the connection came in.
      const proxyPort = this.options.proxyPort();
      if (this.options.platform === "win32") {
        const owners = windowsNetstat("-p", "TCP").then((listed) => parseNetstatOwners(listed ?? "", this.options.selfPid, proxyPort));
        [pidByPort, table] = await Promise.all([owners, readProcessTable("win32")]);
      } else [pidByPort, table] = await this.lookOnMac([...batch.keys()], proxyPort);
    } catch {
      // Names are optional: whatever went wrong, every waiter gets an answer.
      pidByPort = new Map();
    }
    for (const [port, waiters] of batch) {
      const pid = openerOf(pidByPort.get(port) ?? [], table);
      let ref: ProcRef | undefined;
      try {
        ref = pid ? this.refFor(pid, table) : undefined;
      } catch {
        ref = undefined; // Every waiter is answered, whatever a caller's callback does.
      }
      for (const resolve of waiters) resolve(ref);
    }
  }

  /** Who opened the connections from these ports, and those processes with their parents. */
  private async lookOnMac(ports: readonly number[], proxyPort: number): Promise<[Map<number, number[]>, Map<number, ProcRow>]> {
    const { selfPid } = this.options;
    const owners = ownersIn(parseNetstatSockets(await run("netstat", ["-anvl", "-p", "tcp"], 2000)) ?? [], ports, selfPid, proxyPort);
    // Names are read anew every time: a shell that ends in `exec curl` would still be `sh` in a remembered row.
    if (this.parents.size > MAX_PARENTS) this.parents.clear();
    const family = await readWithParents([...owners.values()].flat(), this.options.rootPid(), this.parents);
    // The last user of a connection may have ended while its opener goes on, and before macOS 13 `netstat` does not print what is needed.
    const missing = ports.filter((port) => !owners.get(port)?.some((pid) => family.has(pid)));
    if (missing.length === 0) return [owners, family];
    const filters = missing.flatMap((port) => ["-i", `TCP:${port}`]);
    const [listed, table] = await Promise.all([run("lsof", ["-nP", ...filters, "-sTCP:ESTABLISHED", "-Fpcn"], 2000), readProcessTable("darwin")]);
    return [new Map([...owners, ...parseLsof(listed, selfPid, proxyPort)]), new Map([...family, ...table])];
  }

  private refFor(pid: number, table: Map<number, ProcRow>): ProcRef | undefined {
    const { onAgent, rootPid } = this.options;
    if (!onAgent) return procRefFor(pid, rootPid(), table);
    const agent = agentAbove(pid, table);
    if (agent !== undefined) onAgent(agent);
    return procRefFor(pid, agent, table);
  }
}
