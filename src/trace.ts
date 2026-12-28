import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, posix, resolve, sep } from "node:path";
import { AGENT_LABELS, type AgentName, type AgentRecord, listRecords, readRecord, recordRoots, recordsWith, type ToolCall } from "./records.js";
import { formatBytes, painter, type RenderOptions, truncate } from "./report.js";
import { targetOf } from "./steps.js";
import { printable } from "./store.js";

/**
 * `earwig trace <file>`: which agent sessions on this machine touched a file,
 * and how much of its text the model was given. It compares the file with the
 * agents' own records, so it works for sessions that never ran under earwig.
 */

/** The calls on a file above this size are listed, but its text is not compared. */
const MAX_COMPARED = 64 << 20;
const MAX_LINES = 1_000_000;
/** Words in a row that make one passage. A shorter line is one passage as a whole. */
const PASSAGE = 6;

const wordsOf = (text: string): string[] => text.normalize("NFC").match(/[\p{L}\p{N}_]+/gu) ?? [];

/**
 * UTF-8, UTF-16, or else the first older encoding that fits. With an older one
 * there is a second reading, as garbled UTF-8, because that is how a program
 * that expects UTF-8 hands the file on. Undefined for what is not text.
 */
export function decodeText(bytes: Uint8Array): string[] | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return [new TextDecoder("utf-16le").decode(bytes)];
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return [new TextDecoder("utf-16be").decode(bytes)];
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) {
    // Without a mark at its start, UTF-16 shows by the empty half of each plain character.
    const zeros = [0, 0];
    head.forEach((byte, i) => byte === 0 && (zeros[i % 2] = (zeros[i % 2] as number) + 1));
    const [even = 0, odd = 0] = zeros.map((n) => n / (head.length / 2));
    if (head.length < 8 || Math.max(even, odd) < 0.4 || Math.min(even, odd) > 0.02) return undefined;
    return [new TextDecoder(odd > even ? "utf-16le" : "utf-16be").decode(bytes)];
  }
  // Figures and Latin letters are the same in all of them, so a wrong guess costs only the words in other scripts.
  for (const encoding of ["utf-8", "euc-kr", "shift_jis", "gb18030", "windows-1252"]) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      return encoding === "utf-8" ? [text] : [text, new TextDecoder().decode(bytes)];
    } catch {
      // The next one, then.
    }
  }
  return undefined;
}

const linesOf = (text: string): string[] => {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

interface Place {
  reading: number;
  line: number;
  /** Characters this passage adds to those before it on its line. */
  chars: number;
}

/** Passage -> how many times it was found. */
export type Found = Map<string, number>;

/** What is in both may be the same thing twice, so the larger number counts. */
function merge(into: Found, from: Found): Found {
  for (const [key, times] of from) into.set(key, Math.max(into.get(key) ?? 0, times));
  return into;
}

const unescaped = (text: string) =>
  text.replace(/\\(?:u([0-9a-fA-F]{4})|([nrtbf"\\/]))/g, (_, hex?: string, char?: string) => (hex ? String.fromCharCode(Number.parseInt(hex, 16)) : /["\\/]/.test(char ?? "") ? (char as string) : "\n"));

/**
 * A text cut into passages, to find them in another text. Only the words of a
 * line count, so quotes, spacing and line numbers in between do not matter.
 */
export class Passages {
  readonly lines: number;
  /** Lines, counted from 0, that are empty or too short to be recognised elsewhere. */
  readonly tooShort: number[];
  /** Characters in the words of each line, per reading. 0 for a line that is not compared. */
  private readonly sizes: number[][];
  private readonly places = new Map<string, Place[]>();
  private readonly starts = new Set<string>();
  private readonly lengths = new Set<number>();

  /** @param readings The text, and other ways the same bytes can have been read. */
  constructor(...readings: string[]) {
    this.sizes = readings.map((text, reading) => linesOf(text).map((line, index) => this.addLine(wordsOf(line), reading, index)));
    this.lines = this.sizes[0]?.length ?? 0;
    this.tooShort = this.sizes[0]?.flatMap((chars, line) => (chars === 0 ? [line] : [])) ?? [];
  }

  private addLine(words: readonly string[], reading: number, line: number): number {
    const chars = words.reduce((sum, word) => sum + word.length, 0);
    // One word has to be as long as a key is, several together a bit less.
    if (words.length === 0 || chars < (words.length === 1 ? 16 : words.length < 4 ? 12 : 8)) return 0;
    for (let from = 0; from < words.length; from += PASSAGE) {
      // The last one reaches back, so that it is as long as the others.
      const start = Math.max(0, Math.min(from, words.length - PASSAGE));
      const passage = words.slice(start, start + PASSAGE);
      const key = passage.join(" ");
      const place = { reading, line, chars: words.slice(from, from + PASSAGE).reduce((sum, word) => sum + word.length, 0) };
      const places = this.places.get(key);
      if (places) places.push(place);
      else this.places.set(key, [place]);
      this.starts.add(passage[0] as string);
      this.lengths.add(passage.length);
    }
    return chars;
  }

  find(text: string): Found {
    const found = this.search(text);
    // Output of a script is often JSON inside JSON, with `\\n` written out. It is read both ways.
    return /\\[nrt"\\]/.test(text) ? merge(found, this.search(unescaped(text))) : found;
  }

  private search(text: string): Found {
    const into: Found = new Map();
    if (this.places.size === 0) return into;
    const words = wordsOf(text);
    const longest = Math.max(...this.lengths);
    for (let i = 0; i < words.length; i++) {
      if (!this.starts.has(words[i] as string)) continue;
      let key = "";
      for (let n = 1; n <= longest && i + n <= words.length; n++) {
        key = n === 1 ? (words[i] as string) : `${key} ${words[i + n - 1]}`;
        if (this.lengths.has(n) && this.places.has(key)) into.set(key, (into.get(key) ?? 0) + 1);
      }
    }
    return into;
  }

  /**
   * The lines that the passages are on, and their share of the text (0 to 1). A
   * passage that is in several places counts as often as it was found, on the
   * lines that other passages point to first.
   */
  measure(found: Found): { lines: number[]; share: number } {
    const covered = this.sizes.map(() => new Map<number, number>());
    const credit = ({ reading, line, chars }: Place) => covered[reading]?.set(line, (covered[reading]?.get(line) ?? 0) + chars);
    const repeated: Array<[Place[], number]> = [];
    for (const [key, times] of found) {
      this.sizes.forEach((_, reading) => {
        const places = this.places.get(key)?.filter((place) => place.reading === reading) ?? [];
        if (places.length <= times) places.forEach(credit);
        else repeated.push([places, times]);
      });
    }
    const pointed = covered.map((lines) => new Set(lines.keys()));
    for (const [places, times] of repeated) {
      const likely = (place: Place) => (pointed[place.reading]?.has(place.line) ? 0 : 1);
      [...places].sort((a, b) => likely(a) - likely(b) || a.line - b.line).slice(0, times).forEach(credit);
    }
    const lines: number[] = [];
    let seen = 0;
    let total = 0;
    this.sizes[0]?.forEach((size, line) => {
      total += size;
      // Of each line, the reading that was found best.
      const part = Math.max(0, ...covered.map((reading, i) => (reading.get(line) ?? 0) / (this.sizes[i]?.[line] || Infinity)));
      if (part > 0) lines.push(line);
      seen += part * size;
    });
    return { lines, share: total ? Math.min(1, seen / total) : 0 };
  }
}

/** `[0, 1, 2, 7]` as `[[0, 2], [7, 7]]`. */
export function ranges(lines: readonly number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (last && line === last[1] + 1) last[1] = line;
    else out.push([line, line]);
  }
  return out;
}

/** `C:\a\b`, `C:/a/b` and the `/c/a/b` of Git Bash all become `/c/a/b`, in small letters, as Windows does not tell them from capitals. */
const unixLike = (text: string) =>
  text
    .replaceAll("\\", "/")
    .replace(/(^|[^a-z0-9])([a-z]):(?=\/)/gi, "$1/$2")
    .replace(/file:\/{3}(?=\/)/gi, "file://")
    .toLowerCase();

/** Whether a text names this very file by its path, or only by a name that others may have too. */
export function namesFile(text: string, file: string, cwd: string | undefined, home = homedir()): "path" | "name" | undefined {
  const alike = /^[a-z]:[\\/]|^\\\\/i.test(file) ? unixLike : (path: string) => path;
  const { basename, dirname } = posix;
  // A path on another machine keeps the two slashes it starts with, or it would be a folder of this one.
  const resolve = (from: string, to: string, ...rest: string[]) => ((to.startsWith("/") ? to : from).startsWith("//") ? "/" : "") + posix.resolve(from, to, ...rest);
  const plain = alike(text.normalize("NFC").replace(/\\ /g, " "));
  const wanted = alike(file.normalize("NFC"));
  const [from, user] = [cwd && alike(cwd), alike(home)];
  const name = basename(wanted);
  const folder = dirname(wanted) + (dirname(wanted) === "/" ? "" : "/");
  const spellings = [folder, ...(folder.startsWith(`${user}/`) ? [`~${folder.slice(user.length)}`] : [])];
  let found: "name" | undefined;
  for (let at = plain.indexOf(name); at >= 0; at = plain.indexOf(name, at + 1)) {
    // `report.txt` is not in `old-report.txt`, nor in `report.txt.bak`.
    if (/[\p{L}\p{N}_-]$|[\p{L}\p{N}_-]\.$/u.test(plain.slice(Math.max(0, at - 2), at)) || /^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}_-])/u.test(plain.slice(at + name.length, at + name.length + 2))) continue;
    const before = plain.slice(0, at);
    // /repo/ is not in /backup/repo/, but it is in file:///repo/.
    if (spellings.some((spelling) => before.endsWith(spelling) && !/[^\s"'`()=:;,|<>[\]{}@]$/.test(before.slice(0, -spelling.length).replace(/file:\/\/$/, "")))) return "path";
    const written = /[^\s"'`()=:;,|<>]*$/.exec(before)?.[0] ?? "";
    if (/^[/~]/.test(written)) continue; // The path of another file.
    if (from) {
      const moved = [...before.matchAll(/(?:^|[\s;&|("'`])cd\s+(?:\/d\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|)"']+))/g)].pop();
      const to = moved?.[1] ?? moved?.[2] ?? moved?.[3];
      // Where a variable leads is not known here.
      if (!to?.includes("$") && resolve(from, to?.replace(/^~(?=\/|$)/, user) ?? "", written, name) === wanted) return "path";
    }
    found = "name";
  }
  return found;
}

/** Programs that can send data to another machine, only where a command starts: a search for the word "curl" is not a use of curl. */
const SENDERS =
  /(?:^|[\n;&|(`]|\b(?:sudo|exec|xargs|env|time|nohup)\s)\s*(curl|wget|scp|sftp|rsync|ssh|ftp|nc|ncat|socat|telnet|rclone|gsutil|s3cmd|aws|gcloud|az|gh|git push|npm publish|docker push|curl\.exe|iwr|irm|[Ii]nvoke-(?:[Ww]eb[Rr]equest|[Rr]est[Mm]ethod))(?=\s)|\[\s*["'](curl|wget|scp|sftp|rsync|ssh|nc|aws|gh)["']\s*,/g;
const WRITES = /^(Write|Edit|MultiEdit|NotebookEdit|apply_patch|write|edit|patch)$/;

interface TracedCall {
  at: string;
  tool: string;
  /** What the agent said the call was for, or the program it ran. Never the command itself. */
  about?: string;
  /** Characters that went back to the model. Absent when there is no answer on record. */
  returned?: number;
  /** Lines of the file that were in there, in full or in part, and their share of its text (0 to 1). */
  lines: number;
  share: number;
  ranges: Array<[number, number]>;
  /** A picture or a document went back, so how much of the file it showed is not known. */
  media?: true;
  failed?: true;
  /** Lines of the file that the model itself put into the call. */
  wrote?: number;
  /** The MCP server that got the file's path or text. */
  passedTo?: string;
  senders?: string[];
}

interface TracedSession {
  agent: AgentName;
  id: string;
  app?: string;
  /** Its name only, not its path. */
  folder?: string;
  models: string[];
  subagent?: true;
  calls: TracedCall[];
  lines: number;
  share: number;
}

export interface Trace {
  file: string;
  size: number;
  modified: string;
  lines: number;
  /** Empty, or too short to be recognised elsewhere: these lines count neither way. */
  tooShort: Array<[number, number]>;
  /** The reason, when the text was not compared. */
  notCompared?: string;
  sessions: TracedSession[];
  /** What the model was given over all sessions. */
  given: { lines: number; share: number; ranges: Array<[number, number]> };
  wrote: { lines: number; share: number };
  /** `unreadable`: records that could not be read, or not to their end. */
  searched: { records: number; bytes: number; unreadable?: number };
}

/** An agent can repeat a secret where it says what a command is for. What looks like one is left out. */
const redacted = (text: string) =>
  text
    .replace(/([\p{L}\p{N}_-]*(?:token|key|secret|passw|pwd|auth|credential)[\p{L}\p{N}_-]*["']?\s*[=:]\s*)(?:bearer\s+|basic\s+)?\S+/giu, "$1…")
    .replace(/(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{20,}/g, "…");

/** Never repeats a command, which can hold secrets. */
function about(call: ToolCall): string | undefined {
  const { description } = call.fields;
  return typeof description === "string" && description ? redacted(printable(description)).slice(0, 120) : targetOf(call);
}

/** A call seen before -> whether its answer was on record, and what was made of it. */
type Done = Map<string, { answered: boolean; traced?: TracedCall }>;

function traceRecord(record: AgentRecord, paths: readonly string[], text: Passages | undefined, done: Done, replaced: Set<TracedCall>): { session: TracedSession; given: Found; wrote: Found } | undefined {
  const none: Found = new Map();
  const named = (words: string) => {
    const found = paths.map((path) => namesFile(words, path, record.cwd));
    return found.includes("path") ? "path" : found.find(Boolean);
  };
  const given: Found = new Map();
  const wrote: Found = new Map();
  const calls: TracedCall[] = [];
  const add = (at: number, tool: string, back: Found, more: Partial<TracedCall>): TracedCall => {
    const { lines, share } = text?.measure(back) ?? { lines: [], share: 0 };
    merge(given, back);
    const call = { at: new Date(at).toISOString(), tool: printable(tool), lines: lines.length, share, ranges: ranges(lines), ...more };
    calls.push(call);
    return call;
  };
  for (const { at, text: words, how } of record.given) {
    const key = `${at}|${how}|${words.length}`;
    if (done.has(key)) continue;
    done.set(key, { answered: true });
    const back = text?.find(words) ?? none;
    // A prompt that only talks about the file gave nothing away.
    if (back.size > 0 && (back.size > 2 || named(words))) add(at, how === "prompt" ? "(your message)" : "(attached)", back, { returned: words.length });
  }
  for (const call of record.calls) {
    // A forked or resumed session starts with a copy of the calls before. It counts only if the first had no answer yet.
    const before = done.get(call.id);
    const answered = call.output !== undefined;
    if (before && (before.answered || !answered)) continue;
    if (before?.traced) replaced.add(before.traced);
    const entry: { answered: boolean; traced?: TracedCall } = { answered };
    done.set(call.id, entry);
    const how = named(call.input);
    const back = call.output === undefined ? none : (text?.find(call.output) ?? none);
    const put = text?.find(call.input) ?? none;
    // Without the path it takes more than a passage or two, which another file can have as well.
    if (how !== "path" && back.size < (how ? 1 : 3) && put.size < 3) continue;
    const writes = WRITES.test(call.tool);
    // Without an answer, or with a bad one, nothing says that the file was written.
    const written = writes && answered && !call.failed;
    if (written) merge(wrote, put);
    const server = /^mcp__(.+?)__/.exec(call.tool)?.[1];
    const senders = how && !writes && !server ? [...new Set([...call.input.matchAll(SENDERS)].map((match) => (match[1] ?? match[2]) as string))] : [];
    const purpose = about(call);
    entry.traced = add(call.at, call.tool, back, {
      ...(purpose ? { about: purpose } : {}),
      ...(call.output === undefined ? {} : { returned: call.output.length }),
      ...(call.media ? { media: true } : {}),
      ...(call.failed ? { failed: true } : {}),
      ...(put.size && written ? { wrote: text?.measure(put).lines.length ?? 0 } : {}),
      ...(server ? { passedTo: printable(server) } : {}),
      ...(senders.length ? { senders } : {}),
    });
  }
  if (calls.length === 0) return undefined;
  calls.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const { lines, share } = text?.measure(given) ?? { lines: [], share: 0 };
  return {
    given,
    wrote,
    session: {
      agent: record.agent,
      id: printable(record.id),
      ...(record.app ? { app: printable(record.app) } : {}),
      ...(record.cwd ? { folder: printable(basename(record.cwd)) } : {}),
      models: record.models.map(printable),
      ...(record.file.includes(`${sep}subagents${sep}`) ? { subagent: true as const } : {}),
      calls,
      lines: lines.length,
      share,
    },
  };
}

interface TraceOptions {
  cwd?: string;
  roots?: ReturnType<typeof recordRoots>;
  /** Called before the search starts. */
  onSearch?: (searched: { records: number; bytes: number }) => void;
}

export async function traceFile(given: string, options: TraceOptions = {}): Promise<Trace> {
  const asked = resolve(options.cwd ?? process.cwd(), given);
  const info = statSync(asked, { throwIfNoEntry: false });
  if (!info) throw new Error(`${given} does not exist. earwig compares the file as it is now with what the agents were given, so it needs the file.`);
  if (!info.isFile()) throw new Error(`${given} is not a file`);
  const file = realpathSync.native(asked);
  const content = info.size > MAX_COMPARED ? undefined : decodeText(readFileSync(file));
  const tooLarge = info.size > MAX_COMPARED || (content?.[0]?.match(/\r\n?|\n/g)?.length ?? 0) > MAX_LINES;
  const text = content && !tooLarge ? new Passages(...content) : undefined;
  // However old: an editor or git writes a file anew, and then its dates say nothing about when it was read.
  const records = await listRecords(options.roots);
  const searched: Trace["searched"] = { records: records.length, bytes: records.reduce((sum, record) => sum + record.size, 0) };
  options.onSearch?.(searched);
  // As given, and without links, such as /var for /private/var. An agent may have used either.
  const paths = [...new Set([file, asked])];
  const names = [...new Set(paths.flatMap((path) => [basename(path).normalize("NFC"), basename(path).normalize("NFD")]))];
  const done: Done = new Map();
  const replaced = new Set<TracedCall>();
  const allGiven: Found = new Map();
  const wrote: Found = new Map();
  const found: TracedSession[] = [];
  const { hits, unreadable } = await recordsWith(records, names);
  let missed = unreadable;
  for (const { agent, file: recordFile } of hits) {
    const record = await readRecord(agent, recordFile);
    if (record.incomplete) missed += 1;
    const traced = traceRecord(record, paths, text, done, replaced);
    if (!traced) continue;
    merge(allGiven, traced.given);
    merge(wrote, traced.wrote);
    found.push(traced.session);
  }
  if (missed) searched.unreadable = missed;
  for (const session of found) session.calls = session.calls.filter((call) => !replaced.has(call));
  const sessions = found.filter((session) => session.calls.length > 0);
  // The one that gave the most first; among equals, the earliest.
  sessions.sort((a, b) => b.share - a.share || ((a.calls[0]?.at ?? "") < (b.calls[0]?.at ?? "") ? -1 : 1));
  const all = text?.measure(allGiven) ?? { lines: [], share: 0 };
  const own = text?.measure(wrote) ?? { lines: [], share: 0 };
  return {
    file,
    size: info.size,
    modified: new Date(info.mtimeMs).toISOString(),
    lines: text?.lines ?? 0,
    tooShort: ranges(text?.tooShort ?? []),
    ...(text ? (text.tooShort.length < text.lines ? {} : { notCompared: "it has no line long enough to be recognised elsewhere" }) : { notCompared: tooLarge ? "it is larger than 64 MB, or has more than a million lines" : "it is not a text file" }),
    sessions,
    given: { lines: all.lines.length, share: all.share, ranges: ranges(all.lines) },
    wrote: { lines: own.lines.length, share: own.share },
    searched,
  };
}

/** A share in words: never "0%" for something, nor "100%" for not quite everything. */
export function formatShare(share: number): string {
  if (share <= 0) return "0%";
  if (share < 0.01) return "under 1%";
  if (share < 1 && share > 0.99) return "over 99%";
  return `${Math.round(share * 100)}%`;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** How many lines can be recognised elsewhere. */
export const comparable = (trace: Trace) => trace.tooShort.reduce((left, [from, to]) => left - (to - from + 1), trace.lines);

export function traceVerdict(trace: Trace): string {
  const { sessions, given, wrote } = trace;
  const calls = sessions.reduce((sum, session) => sum + session.calls.length, 0);
  if (sessions.length === 0) return "No agent session on record here touched this file.";
  const where = count(sessions.length, "session");
  const skipped = trace.lines - comparable(trace);
  if (trace.notCompared) return `${count(calls, "call")} in ${where} touched this file. How much of it a model was given is not known: ${trace.notCompared}.`;
  if (given.lines === 0) return `${count(calls, "call")} in ${where} touched this file, and none of its text was found in what a model was given.${wrote.lines ? ` An agent wrote ${formatShare(wrote.share)} of it.` : ""}`;
  return `${formatShare(given.share)} of its text was given to a model: ${given.lines} of ${count(comparable(trace), "line")}, in full or in part${skipped ? ` (${skipped} more ${skipped === 1 ? "is" : "are"} empty or too short to recognise)` : ""}.${wrote.lines ? ` An agent wrote ${formatShare(wrote.share)} of it.` : ""}`;
}

export function traceNotes(trace: Trace): string[] {
  const notes: string[] = [];
  const calls = trace.sessions.flatMap((session) => session.calls);
  const senders = [...new Set(calls.flatMap((call) => call.senders ?? []))];
  if (senders.length) notes.push(`Commands that name the file also name ${senders.join(", ")}, which can send data to another machine. Look at those calls in the session.`);
  const servers = [...new Set(calls.flatMap((call) => call.passedTo ?? []))];
  if (servers.length) notes.push(`MCP ${servers.length === 1 ? "server" : "servers"} ${servers.join(", ")} got the file's path or some of its text.`);
  if (calls.some((call) => call.media)) notes.push("A picture or document went back to the model. How much of the file it showed is not known.");
  const { unreadable } = trace.searched;
  if (unreadable) notes.push(`${count(unreadable, "record")} could not be read to the end, so something may be missing here.`);
  const last = calls.reduce((latest, call) => (call.at > latest ? call.at : latest), "");
  if (calls.length && trace.modified > last) notes.push("The file was changed after the last of these calls. It was compared as it is now.");
  return notes;
}

export const TRACE_LIMITS =
  "Read from the records that Claude Code and Codex keep on this machine, as far as the file's name is in them; other agents, and records that were deleted, are not covered. Figures that were worked out from the file (sums, averages, another number format) are not recognised, nor is a copy under another name.";

/** A path as people write it, which also keeps the user's name out of a page that is passed on. */
export const shortPath = (path: string, home = homedir()) => (path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path);

export function sessionTitle(session: TracedSession): string {
  const app = session.app?.includes("desktop") ? "desktop app" : session.app;
  return [`${AGENT_LABELS[session.agent]}${app ? ` (${app})` : ""}${session.subagent ? ", a subagent" : ""}`, session.folder, session.models.join(", ")].filter(Boolean).join(" · ");
}

export function outcome(call: TracedCall, compared: boolean): string {
  const parts: string[] = [];
  if (call.wrote) parts.push(`wrote ${count(call.wrote, "line")} of it`);
  if (call.lines > 0) parts.push(`gave the model ${count(call.lines, "line")} (${formatShare(call.share)})`);
  else if (call.media) parts.push("gave the model a picture or document");
  else if (call.failed) parts.push("failed");
  else if (call.returned === undefined) parts.push("no answer on record");
  else if (compared && !call.wrote) parts.push("gave the model none of its text");
  if (call.passedTo) parts.push(`went to MCP server ${call.passedTo}`);
  if (call.senders) parts.push(`command names ${call.senders.join(", ")}`);
  return parts.join("; ") || "touched it";
}

const local = (iso: string) => {
  const at = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
};
export { local as traceTime };

/** Per session, on a terminal. The rest is counted. */
const CALLS_SHOWN = 12;

/** At most `max` calls, still in order: those with a sending program or an MCP server, then those that gave the model most, then the earliest. */
function telling(calls: readonly TracedCall[], max: number): TracedCall[] {
  const weight = (call: TracedCall) => (call.senders || call.passedTo ? 4 : 0) + call.share + (call.wrote || call.media ? 1 : 0);
  const kept = new Set([...calls].sort((a, b) => weight(b) - weight(a)).slice(0, max));
  return calls.filter((call) => kept.has(call));
}

export function renderTrace(trace: Trace, options: RenderOptions = {}): string {
  const paint = painter(options.color ?? false);
  const width = Math.max(72, options.width ?? 100);
  const lines = ["", `${paint.bold("earwig trace")} ${paint.dim("·")} ${printable(basename(trace.file))} ${paint.dim("·")} ${formatBytes(trace.size)}${trace.lines ? `${paint.dim(" · ")}${count(trace.lines, "line")}` : ""}`, ""];
  const verdict = `  ${traceVerdict(trace)}`;
  lines.push(trace.given.lines > 0 ? paint.yellow(verdict) : verdict);
  for (const session of trace.sessions) {
    lines.push("", paint.cyan(`  ${truncate(sessionTitle(session), width - 2)}`));
    const shown = width === Infinity ? session.calls : telling(session.calls, CALLS_SHOWN);
    const toolWidth = Math.min(28, shown.reduce((max, call) => Math.max(max, call.tool.length), 4));
    const results = shown.map((call) => outcome(call, !trace.notCompared));
    const resultWidth = Math.min(width === Infinity ? Infinity : Math.max(30, width - toolWidth - 46), results.reduce((max, result) => Math.max(max, result.length), 0));
    shown.forEach((call, i) => {
      const result = (results[i] as string).padEnd(resultWidth);
      const painted = call.lines > 0 || call.senders || call.passedTo ? paint.yellow(result) : result;
      const room = width - toolWidth - Math.max(resultWidth, result.length) - 27;
      lines.push(`  ${paint.dim(local(call.at))}  ${truncate(call.tool, toolWidth).padEnd(toolWidth)}  ${painted}  ${room > 8 ? paint.dim(truncate(call.about ?? "", room)) : ""}`.trimEnd());
    });
    if (shown.length < session.calls.length) lines.push(paint.dim(`  … and ${session.calls.length - shown.length} more; --html or --json lists all of them`));
  }
  lines.push("");
  for (const note of traceNotes(trace)) lines.push(paint.yellow(`  ${note}`));
  lines.push(paint.dim(`  Searched ${count(trace.searched.records, "record")} (${formatBytes(trace.searched.bytes)}). ${TRACE_LIMITS}`), "");
  return lines.join("\n");
}
