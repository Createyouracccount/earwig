import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRunning, parseEvent, readSessionHeader } from "./store.js";
import { CATEGORY_LABELS, type DirectEvent, type OpenEvent, type ProcRef, type RefusedEvent, type SessionEvent } from "./types.js";

const seconds = (t: number) => `${(t / 1000).toFixed(1).padStart(7)}s`;
const who = (proc: ProcRef | undefined) => (proc ? `  <- ${proc.chain.join(" > ") || proc.label}` : "");

function formatLive(open: OpenEvent, color: boolean): string {
  const mark = open.action === "block" ? "BLOCK" : "     ";
  const line = `${seconds(open.t)} ${mark} ${open.host}:${open.port}  ${CATEGORY_LABELS[open.category] ?? CATEGORY_LABELS.unknown}${who(open.proc)}`;
  if (!color) return line;
  if (open.action === "block") return `\x1b[31m${line}\x1b[0m`;
  return open.category === "unknown" ? `\x1b[33m${line}\x1b[0m` : line;
}

function formatDirect(event: DirectEvent, color: boolean): string {
  const endpoint = event.remote.includes(":") ? `[${event.remote}]:${event.port}` : `${event.remote}:${event.port}`;
  const line = `${seconds(event.t)} AROUND ${endpoint}  not through earwig${who(event.proc)}`;
  return color ? `\x1b[33m${line}\x1b[0m` : line;
}

function formatRefused(event: RefusedEvent, color: boolean): string {
  const what = event.kind === "lookup" ? "a name lookup" : event.port ? `a connection to port ${event.port}` : "a connection";
  const line = `${seconds(event.t)} REFUSE ${what}${event.count > 1 ? ` ×${event.count}` : ""}  not through earwig${who(event.proc)}`;
  return color ? `\x1b[31m${line}\x1b[0m` : line;
}

function liveLine(event: SessionEvent, color: boolean): string | undefined {
  if (event.type === "open") return formatLive(event, color);
  if (event.type === "proc") return `          (connection ${event.id} was opened by ${event.proc.chain.join(" > ") || event.proc.label})`;
  if (event.type === "direct") return formatDirect(event, color);
  if (event.type === "refused") return formatRefused(event, color);
  return undefined;
}

/** How long the same connection, made again, is only counted. */
const AGAIN_MS = 60_000;

/**
 * The lines of one session. A connection that a program repeats is only counted,
 * and said at most once a minute, or it would push the rest off the screen.
 * One whose program is not known always has its line: it could be anybody's.
 */
export class LiveLines {
  private readonly shown = new Map<string, { line: string; at: number; more: number }>();

  constructor(private readonly color: boolean) {}

  add(event: SessionEvent): string[] {
    if (event.type === "end") return this.counted(event.t, true);
    const line = liveLine(event, this.color);
    if (line === undefined) return [];
    if ((event.type !== "open" && event.type !== "direct") || !event.proc) return [line];
    const to = event.type === "open" ? [event.action, event.host] : ["around", event.remote];
    const key = JSON.stringify([...to, event.port, event.proc.label, ...event.proc.chain]);
    const before = this.shown.get(key);
    if (before && (before.more > 0 || event.t - before.at < AGAIN_MS)) {
      before.more += 1;
      return this.counted(event.t);
    }
    const lines = this.counted(event.t);
    // Without its time, which is another one when it is said again.
    this.shown.set(key, { line: line.replace(seconds(event.t), ""), at: event.t, more: 0 });
    return [...lines, line];
  }

  /** Says at `t` what was only counted for a minute, or all of it, and forgets what did not come again. */
  private counted(t: number, all = false): string[] {
    const lines: string[] = [];
    for (const [key, entry] of this.shown) {
      if (!all && t - entry.at < AGAIN_MS) continue;
      if (entry.more === 0) this.shown.delete(key);
      else {
        lines.push(`${seconds(t)}${entry.line}  (${entry.more} more since ${seconds(entry.at).trim()})`);
        entry.at = t;
        entry.more = 0;
      }
    }
    return lines;
  }
}

class Follower {
  ended = false;
  readonly lines: LiveLines;
  private offset = 0; // In bytes: host names are ASCII, but nothing guarantees the whole file is.
  private carry: Buffer = Buffer.alloc(0);

  constructor(
    readonly id: string,
    readonly file: string,
    color: boolean,
  ) {
    this.lines = new LiveLines(color);
  }

  /** The events added since the last call. A line that is still being written waits for the next one. */
  read(): SessionEvent[] {
    let size: number;
    try {
      size = statSync(this.file).size;
    } catch {
      this.ended = true; // Deleted.
      return [];
    }
    if (size <= this.offset) return [];
    const chunk = Buffer.alloc(size - this.offset);
    const fd = openSync(this.file, "r");
    const read = readSync(fd, chunk, 0, chunk.length, this.offset);
    closeSync(fd);
    this.offset += read;
    const fresh = Buffer.concat([this.carry, chunk.subarray(0, read)]);
    const lastNewline = fresh.lastIndexOf(10);
    this.carry = fresh.subarray(lastNewline + 1);
    const events: SessionEvent[] = [];
    for (const line of fresh.subarray(0, lastNewline + 1).toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        events.push(parseEvent(line));
      } catch {
        // A torn line. The rest of the file is still good.
      }
    }
    return events;
  }
}

function hasEnded(file: string): boolean {
  try {
    const fd = openSync(file, "r");
    const size = statSync(file).size;
    const tail = Buffer.alloc(Math.min(size, 1024));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    closeSync(fd);
    return /(^|\n)\{"type":"end"[^\n]*\n?$/.test(tail.toString("utf8"));
  } catch {
    return true;
  }
}

const EVERY_MS = 250;

/** Follows every session that is running or starts from now on. Runs until `stop` fires, or for ever. */
export async function watchSessions(dir: string, write: (text: string) => void, color = false, stop?: AbortSignal): Promise<number> {
  const known = new Set<string>();
  const following = new Map<string, Follower>();
  let heading = "";
  let first = true;
  write("watching for earwig sessions. Ctrl-C to stop.\n");
  while (!stop?.aborted) {
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".jsonl") && !known.has(name)).sort();
    } catch {
      // No session has been recorded yet.
    }
    for (const name of names) {
      known.add(name);
      const file = join(dir, name);
      // At the start only what is still going on is of interest.
      if (first && (hasEnded(file) || !isRunning(readSessionHeader(file) ?? {}))) continue;
      following.set(name, new Follower(name.slice(0, -".jsonl".length), file, color));
    }
    first = false;
    for (const [name, follower] of following) {
      const lines: string[] = [];
      let command = "";
      for (const event of follower.read()) {
        if (event.type === "session") command = ` · ${event.command}`;
        lines.push(...follower.lines.add(event));
        if (event.type === "end") {
          follower.ended = true;
          lines.push(`== session ${follower.id} ended ==`);
        }
      }
      if (command || (lines.length > 0 && heading !== follower.id)) {
        heading = follower.id;
        lines.unshift(`\n== session ${follower.id}${command} ==`);
      }
      if (lines.length > 0) write(`${lines.join("\n")}\n`);
      if (follower.ended) following.delete(name);
    }
    await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
  }
  return 0;
}
