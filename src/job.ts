import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { descendantsOf, type ProcRow, readProcessTable, runTool } from "./attribution.js";

/** The job that earwig is part of: whether a terminal's Ctrl-C reaches it, and what the wrapped command left running. */

/**
 * True when a terminal delivers Ctrl-C to earwig. The standard streams do not
 * tell: all three can be redirected in a foreground job, and a background job
 * can have the terminal as its output. Undefined when there is no way to tell.
 */
export async function inForeground(platform: NodeJS.Platform = process.platform): Promise<boolean | undefined> {
  let groups: string[] = [];
  if (platform === "linux") {
    // After the name in parentheses: state, parent, group, session, terminal, foreground group.
    const stat = await readFile("/proc/self/stat", "utf8").catch(() => "");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    groups = [fields[2] ?? "", fields[5] ?? ""];
  } else if (platform === "darwin") {
    groups = (await runTool("ps", ["-o", "pgid=,tpgid=", "-p", String(process.pid)], 1000)).trim().split(/\s+/);
  }
  const [own, foreground] = groups;
  return own && foreground ? own === foreground : undefined;
}

interface LeftoverQuery {
  sessionId: string;
  /** Every process that was there before the command, from `processesNow()`: none of them can be the command's. */
  before: ReadonlySet<number>;
  /** The command, and every process that was seen to belong to it. Only Windows needs them. */
  members?: readonly Pick<ProcRow, "pid" | "born">[];
  platform?: NodeJS.Platform;
}

/**
 * Every process there is, asked before the command starts. Empty on Linux,
 * which does not need it. The first answer on Windows is slow and the command
 * could be over by then, so it is waited for here, but only for so long.
 */
export async function processesNow(platform: NodeJS.Platform = process.platform): Promise<Set<number>> {
  if (platform === "win32") {
    const waited = new AbortController();
    const table = await Promise.race([readProcessTable(platform), setTimeout(5000, undefined, { signal: waited.signal }).catch(() => undefined)]);
    waited.abort();
    return new Set(table?.keys());
  }
  if (platform !== "darwin") return new Set();
  const pids = (await runTool("ps", ["-axo", "pid="], 2000)).split("\n").map(Number);
  return new Set(pids.filter((pid) => pid > 0));
}

/**
 * The processes that a command which has ended left running. Their parent is
 * gone, so the process tree no longer leads to them.
 *   - Linux: they inherited the session's id in their environment.
 *   - macOS: the same, but no environment shows for programs that come with the
 *     system, nor for one that has overwritten it with a title, as npm does. Such
 *     a process counts if it started one that has the id, or if it is an orphan in
 *     earwig's own process group. So one that left the group can be missed, and
 *     one that the script around earwig detached meanwhile is wrongly counted.
 *   - Windows: a process keeps the id of its ended parent, so the tree still leads
 *     from `members` to it, unless a parent in between came and went unseen.
 */
export async function leftBehind({ sessionId, before, members = [], platform = process.platform }: LeftoverQuery): Promise<number[]> {
  const mark = `EARWIG_SESSION=${sessionId}`;
  if (platform === "linux") {
    const pids = (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name)).map(Number);
    const found: number[] = [];
    for (let i = 0; i < pids.length; i += 32) {
      await Promise.all(
        pids.slice(i, i + 32).map(async (pid) => {
          // Only the user's own processes can be read; nobody else's can be the command's.
          const environment = await readFile(`/proc/${pid}/environ`, "latin1").catch(() => "");
          if (environment.split("\0").includes(mark)) found.push(pid);
        }),
      );
    }
    return found;
  }
  if (platform === "win32") {
    const table = await readProcessTable(platform);
    // An id that another process has by now leads to that one's children, not to the command's.
    const own = members.filter(({ pid, born }) => !born || (table.get(pid)?.born ?? born) === born);
    const found = new Set(own.flatMap(({ pid }) => [...descendantsOf(table, pid)]));
    // conhost.exe draws the window of another program and ends with it.
    return [...found].filter((pid) => pid !== process.pid && table.has(pid) && table.get(pid)?.exe !== "conhost" && !before.has(pid));
  }
  if (platform !== "darwin") return [];
  const rows = (await runTool("ps", ["-xwwo", "pid=,ppid=,pgid=,command="], 2000))
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line))
    .map((match) => ({ pid: Number(match?.[1]), ppid: Number(match?.[2]), group: Number(match?.[3]), command: match?.[4] ?? "" }));
  const ownGroup = rows.find((row) => row.pid === process.pid)?.group;
  // The command has ended, so what earwig is the parent of now is a tool of its own, such as this ps.
  const started = rows.filter((row) => row.pid > 1 && row.ppid !== process.pid && !before.has(row.pid));
  if (started.length === 0) return [];
  const commands = new Map(started.map((row) => [row.pid, row.command]));
  const environments = new Map<number, string>();
  for (const line of (await runTool("ps", ["eww", "-o", "pid=,command=", "-p", started.map((row) => row.pid).join(",")], 2000)).split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    // The environment follows the command line, whose own text says nothing about it.
    const command = commands.get(Number(match?.[1]));
    if (match?.[2] && command !== undefined && match[2].startsWith(command)) environments.set(Number(match[1]), ` ${match[2].slice(command.length)} `);
  }
  // Nearly every process has a PATH. One that shows it without the id was started by somebody else.
  const shows = (pid: number) => / (EARWIG_SESSION|PATH)=/.test(environments.get(pid) ?? "");
  const found = started
    .filter(({ pid, ppid, group }) => {
      // Whoever the parent is: a server's may be an `npm run dev` that shows nothing.
      if (shows(pid)) return environments.get(pid)?.includes(` ${mark} `);
      // An empty list means that ps failed, so nothing is known about who was there first.
      return ppid === 1 && before.size > 0 && group === ownGroup;
    })
    .map((row) => row.pid);
  // The list grows while it is walked, up to the command and down to the last grandchild.
  for (const pid of found) {
    const parent = started.find((row) => row.pid === pid)?.ppid;
    for (const row of started) if (((row.pid === parent && !shows(row.pid)) || row.ppid === pid) && !found.includes(row.pid)) found.push(row.pid);
  }
  return found;
}

export function stillRunning(pids: readonly number[], platform: NodeJS.Platform = process.platform): number[] {
  return pids.filter((pid) => {
    try {
      process.kill(pid, 0); // Signal 0 only asks whether the process exists.
    } catch {
      return false;
    }
    if (platform !== "linux") return true;
    // In a container without an init process, one that has ended stays listed as a zombie.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
    } catch {
      return false;
    }
  });
}
