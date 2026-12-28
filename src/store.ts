import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, CloseEvent, DirectEvent, EndEvent, OpenEvent, ProcRef, RefusedEvent, SessionEvent, SessionHeader } from "./types.js";

/**
 * Text that is safe to print. Control characters can move the cursor, and marks for right-to-left
 * text can make a name read as another. Names come from files, from the network and from
 * recordings that somebody else may have edited.
 */
export function printable(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "?");
}

/** Reads one line of a session log. Throws when it is not JSON. */
export function parseEvent(line: string): SessionEvent {
  return JSON.parse(line, (_key, value: unknown) => (typeof value === "string" ? printable(value) : value)) as SessionEvent;
}

function earwigHome(): string {
  return process.env.EARWIG_HOME || join(homedir(), ".earwig");
}

export function sessionsDir(): string {
  return join(earwigHome(), "sessions");
}

/** Sortable id such as `20261224-173005-042-9f3a`: local date, time, milliseconds, random suffix. */
export function newSessionId(now = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}-${pad(now.getMilliseconds(), 3)}-${randomBytes(2).toString("hex")}`;
}

/**
 * Appends events to one session file, one JSON object per line. Recording must never get in the
 * way of the wrapped command: a line that cannot be written is kept in memory, so the report at
 * the end is still complete, and `problem` says that the file is not.
 */
export class SessionWriter {
  readonly file: string;
  private readonly fd: number;
  private readonly unsaved: string[] = [];
  private failure: string | undefined;
  /** True when the last write may have left part of a line behind. */
  private torn = false;

  constructor(header: SessionHeader, dir = sessionsDir()) {
    this.file = join(dir, `${header.id}.jsonl`);
    try {
      // Which hosts someone talks to is nobody else's business on a shared machine.
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // "x" refuses to reuse a file, so two sessions can never interleave in one log.
      this.fd = openSync(this.file, "ax+", 0o600);
      appendFileSync(this.fd, JSON.stringify(header) + "\n");
    } catch (error) {
      throw new Error(`cannot write a session log in ${dir}: ${(error as Error).message}. Set EARWIG_HOME to a folder you can write to.`);
    }
  }

  // Synchronous appends keep the log complete even if the process is killed.
  write(event: SessionEvent): void {
    const line = JSON.stringify(event);
    try {
      appendFileSync(this.fd, `${this.torn ? "\n" : ""}${line}\n`);
      this.torn = false;
    } catch (error) {
      this.torn = true;
      this.failure ??= (error as Error).message;
      this.unsaved.push(line);
    }
  }

  /** Everything recorded so far, whether or not it could be saved. */
  session(): Session {
    const size = fstatSync(this.fd).size;
    const saved = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(this.fd, saved, read, size - read, read);
      if (n === 0) break;
      read += n;
    }
    return parseSession([saved.toString("utf8", 0, read), ...this.unsaved].join("\n"));
  }

  /** Why the file on disk is not the whole session, or undefined when it is. */
  get problem(): string | undefined {
    if (this.failure) return this.failure;
    return existsSync(this.file) ? undefined : "the file was removed while the command was running";
  }

  close(): void {
    closeSync(this.fd);
  }

  /** Removes the recording of a command that never started. */
  discard(): void {
    this.close();
    rmSync(this.file, { force: true });
  }
}

export interface Session {
  header: SessionHeader;
  opens: OpenEvent[];
  closes: Map<number, CloseEvent>;
  directs: DirectEvent[];
  refusals: RefusedEvent[];
  agents: AgentEvent[];
  end?: EndEvent;
}

export function parseSession(text: string): Session {
  let header: SessionHeader | undefined;
  const opens: OpenEvent[] = [];
  const closes = new Map<number, CloseEvent>();
  const directs: DirectEvent[] = [];
  const refusals: RefusedEvent[] = [];
  const agents: AgentEvent[] = [];
  const lateNames = new Map<number, ProcRef>();
  let end: EndEvent | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event: SessionEvent;
    try {
      event = parseEvent(line);
    } catch {
      continue; // A torn final line from a killed process is not an error.
    }
    if (event.type === "session") header = event;
    else if (event.type === "open") opens.push(event);
    else if (event.type === "proc") lateNames.set(event.id, event.proc);
    else if (event.type === "close") closes.set(event.id, event);
    else if (event.type === "direct") directs.push(event);
    else if (event.type === "refused") refusals.push({ ...event, count: Number.isSafeInteger(event.count) && event.count > 0 ? event.count : 1 });
    else if (event.type === "agent") agents.push(event);
    else if (event.type === "end") end = event;
  }
  if (!header) throw new Error("not an earwig session file: no session header");
  for (const open of opens) {
    const proc = open.proc ?? lateNames.get(open.id);
    if (proc) open.proc = proc;
  }
  return { header, opens: opens.sort((a, b) => a.id - b.id), closes, directs, refusals, agents, end };
}

export function readSession(file: string): Session {
  return parseSession(readFileSync(file, "utf8"));
}

/** The first line of a session file, without reading the rest. Undefined if that line cannot be read. */
export function readSessionHeader(file: string): Partial<SessionHeader> | undefined {
  try {
    const fd = openSync(file, "r");
    try {
      const head = Buffer.alloc(4096);
      const text = head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0));
      const header: unknown = JSON.parse(text.slice(0, text.indexOf("\n") >>> 0));
      return header && typeof header === "object" ? (header as Partial<SessionHeader>) : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** True while the earwig that writes this session is still there. Recordings without a pid are taken to be running until they have an end. */
export function isRunning(header: Partial<SessionHeader>): boolean {
  if (!header.pid) return true;
  try {
    process.kill(header.pid, 0); // Signal 0 only asks whether the process exists.
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function startedAtOf(file: string): number | undefined {
  const startedAt = readSessionHeader(file)?.startedAt;
  const time = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

/** Session ids, oldest first by recorded start time. An id is in local time, which repeats an hour when clocks go back. */
export function listSessionIds(dir = sessionsDir()): string[] {
  if (!existsSync(dir)) return [];
  const sessions = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({ id: name.slice(0, -".jsonl".length), started: startedAtOf(join(dir, name)) }));
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  // Files whose first line cannot be read come first, by id, so that the newest session can always
  // be read. One rule for every pair, or the order would depend on how the sort compares them.
  return sessions
    .sort((a, b) => {
      if (a.started === undefined || b.started === undefined) return a.started === b.started ? byId(a, b) : a.started === undefined ? -1 : 1;
      return a.started - b.started || byId(a, b);
    })
    .map((s) => s.id);
}

/** Resolves `undefined` (latest), a full id, or the unique start or end of one to a session file. */
export function resolveSessionFile(idOrPrefix?: string, dir = sessionsDir()): string {
  const ids = listSessionIds(dir);
  if (ids.length === 0) throw new Error(`no sessions recorded yet in ${dir}`);
  if (!idOrPrefix) return join(dir, `${ids[ids.length - 1]}.jsonl`);
  const matches = ids.filter((id) => id === idOrPrefix || id.startsWith(idOrPrefix) || id.endsWith(idOrPrefix));
  if (matches.length === 0) throw new Error(`no session matches "${idOrPrefix}"`);
  if (matches.length > 1) throw new Error(`"${idOrPrefix}" matches ${matches.length} sessions; be more specific`);
  return join(dir, `${matches[0]}.jsonl`);
}
