import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

/**
 * The records that Claude Code and Codex keep of their sessions on this
 * machine. earwig only reads them. Neither vendor documents the format, so
 * everything in it is optional, and a line that makes no sense is skipped.
 */

export type AgentName = "claude-code" | "codex";
export const AGENT_LABELS: Record<AgentName, string> = { "claude-code": "Claude Code", codex: "Codex" };

export interface ToolCall {
  id: string;
  /** Milliseconds since 1970. */
  at: number;
  tool: string;
  /** All text the model passed to the tool, and the fields it came in. */
  input: string;
  fields: Record<string, unknown>;
  /** The text that went back to the model. */
  output?: string;
  answeredAt?: number;
  /** True when a picture or a document went back, which cannot be compared as text. */
  media?: boolean;
  failed?: boolean;
}

/** Text that the model was given without asking for it: a prompt, an attached file. */
interface GivenText {
  at: number;
  text: string;
  how: "prompt" | "attachment";
}

export interface AgentRecord {
  agent: AgentName;
  id: string;
  file: string;
  cwd?: string;
  /** The program around the agent, in the vendor's own words, such as `claude-desktop` or `codex_exec`. */
  app?: string;
  models: string[];
  calls: ToolCall[];
  given: GivenText[];
  incomplete?: boolean;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const object = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Every piece of text inside a value, one per line. */
function textIn(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || depth > 12) return "";
  return Object.values(value).map((inner) => textIn(inner, depth + 1)).filter(Boolean).join("\n");
}

function answer(content: unknown): { output: string; media: boolean } {
  if (typeof content === "string") return { output: content, media: false };
  const parts = Array.isArray(content) ? content.map(object) : [object(content)];
  const media = parts.some((part) => /image|document|audio/.test(text(part.type) ?? ""));
  return { output: parts.map((part) => text(part.text) ?? text(part.content) ?? "").filter(Boolean).join("\n"), media };
}

function readClaudeLine(row: Record<string, unknown>, record: AgentRecord, calls: Map<string, ToolCall>): void {
  const at = Date.parse(text(row.timestamp) ?? "");
  if (Number.isNaN(at)) return;
  record.cwd ??= text(row.cwd);
  record.app ??= text(row.entrypoint);
  if (row.type === "attachment") {
    const given = textIn(row.attachment);
    if (given) record.given.push({ at, text: given, how: "attachment" });
    return;
  }
  if (row.type !== "user" && row.type !== "assistant") return;
  const message = object(row.message);
  const model = text(message.model);
  if (row.type === "assistant" && model && !model.startsWith("<") && !record.models.includes(model)) record.models.push(model);
  if (row.type === "user" && typeof message.content === "string") record.given.push({ at, text: message.content, how: "prompt" });
  for (const part of list(message.content).map(object)) {
    const id = text(part.id) ?? text(part.tool_use_id) ?? "";
    if (part.type === "tool_use" && id && !calls.has(id)) {
      const call: ToolCall = { id, at, tool: text(part.name) ?? "?", input: textIn(part.input), fields: object(part.input) };
      calls.set(id, call);
      record.calls.push(call);
    } else if (part.type === "tool_result") {
      const call = calls.get(id);
      if (!call || call.output !== undefined) continue;
      const { output, media } = answer(part.content);
      Object.assign(call, { output, answeredAt: at, ...(media ? { media } : {}), ...(part.is_error === true ? { failed: true } : {}) });
    } else if (part.type === "text" && row.type === "user" && text(part.text)) record.given.push({ at, text: part.text as string, how: "prompt" });
  }
}

function readCodexLine(row: Record<string, unknown>, record: AgentRecord, calls: Map<string, ToolCall>): void {
  const at = Date.parse(text(row.timestamp) ?? "");
  const payload = object(row.payload);
  if (row.type === "session_meta") {
    record.id = text(payload.id) ?? record.id;
    record.cwd ??= text(payload.cwd);
    record.app ??= text(payload.originator);
  }
  if (row.type === "turn_context") {
    const model = text(payload.model);
    if (model && !record.models.includes(model)) record.models.push(model);
  }
  if (row.type !== "response_item" || Number.isNaN(at)) return;
  const kind = text(payload.type) ?? "";
  const id = text(payload.call_id) ?? "";
  if (kind.endsWith("_call_output")) {
    const call = calls.get(id);
    if (!call || call.output !== undefined) return;
    const { output, media } = answer(payload.output);
    Object.assign(call, { output, answeredAt: at, ...(media ? { media } : {}) });
  } else if (kind.endsWith("_call") && id && !calls.has(id)) {
    const raw = text(payload.arguments) ?? text(payload.input);
    let fields = object(payload.action);
    try {
      if (raw !== undefined) fields = object(JSON.parse(raw));
    } catch {
      // A tool that takes free text, such as a patch.
    }
    const input = textIn(fields) || (raw ?? "");
    const call: ToolCall = { id, at, tool: text(payload.name) ?? kind.replace(/_call$/, ""), input, fields };
    calls.set(id, call);
    record.calls.push(call);
  } else if (kind === "message" && payload.role === "user") {
    const given = answer(payload.content).output;
    if (given) record.given.push({ at, text: given, how: "prompt" });
  }
}

/** `from` is in milliseconds since 1970. `incomplete` is set when the file could not be read to its end. */
export async function readRecord(agent: AgentName, file: string, from = -Infinity): Promise<AgentRecord> {
  const record: AgentRecord = { agent, id: basename(file, ".jsonl"), file, models: [], calls: [], given: [] };
  const calls = new Map<string, ToolCall>();
  const lines = createInterface({ input: createReadStream(file, { highWaterMark: 1 << 20 }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      // Claude Code also logs each request it makes; those repeat the whole conversation.
      if (!line || line.startsWith('{"type":"api-request')) continue;
      let row: Record<string, unknown>;
      try {
        row = object(JSON.parse(line));
      } catch {
        continue; // Still being written, or cut short.
      }
      if (Date.parse(text(row.timestamp) ?? "") < from) continue;
      if (agent === "codex") readCodexLine(row, record, calls);
      else readClaudeLine(row, record, calls);
    }
  } catch {
    record.incomplete = true; // Removed or made unreadable meanwhile: what was read so far stands.
  }
  return record;
}

interface RecordFile {
  agent: AgentName;
  file: string;
  size: number;
  born: number;
}

export function recordRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): Array<{ agent: AgentName; dir: string }> {
  return [
    { agent: "claude-code", dir: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects") },
    { agent: "codex", dir: join(env.CODEX_HOME || join(home, ".codex"), "sessions") },
    { agent: "codex", dir: join(env.CODEX_HOME || join(home, ".codex"), "archived_sessions") },
  ];
}

/** Every record on this machine, oldest first. */
export async function listRecords(roots = recordRoots()): Promise<RecordFile[]> {
  const found: RecordFile[] = [];
  for (const { agent, dir } of roots) {
    const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
    await Promise.all(
      names.filter((name) => name.endsWith(".jsonl")).map(async (name) => {
        const file = join(dir, name);
        const info = await stat(file).catch(() => undefined);
        if (info?.isFile()) found.push({ agent, file, size: info.size, born: info.birthtimeMs || info.mtimeMs });
      }),
    );
  }
  return found.sort((a, b) => a.born - b.born || (a.file < b.file ? -1 : 1));
}

const CHUNK = 4 << 20;

/** Whether a file has one of the byte strings in it, without holding it in memory. Undefined when it cannot be read. */
async function contains(file: string, needles: readonly Buffer[], anyCase: boolean): Promise<boolean | undefined> {
  // Decoding UTF-8 takes several times as long, and is not needed to find plain Latin letters.
  const encoding = needles.every((needle) => needle.every((byte) => byte < 0x80)) ? "latin1" : "utf8";
  const small = (bytes: Buffer) => bytes.toString(encoding).toLowerCase();
  const smallNeedles = anyCase ? needles.map(small) : [];
  // Twice the length, as a letter can have more bytes in its other case.
  const overlap = needles.reduce((max, needle) => Math.max(max, needle.length), 1) * 2;
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.allocUnsafe(CHUNK + overlap);
    let kept = 0;
    for (let position = 0; ; ) {
      const { bytesRead } = await handle.read(buffer, kept, CHUNK, position);
      if (bytesRead === 0) return false;
      position += bytesRead;
      const filled = buffer.subarray(0, kept + bytesRead);
      if (anyCase) {
        const text = small(filled);
        if (smallNeedles.some((needle) => text.includes(needle))) return true;
      } else if (needles.some((needle) => filled.includes(needle))) return true;
      kept = Math.min(overlap, filled.length);
      buffer.copyWithin(0, filled.length - kept, filled.length);
    }
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** The records that have one of the texts in them. `anyCase` is for file names on Windows, which does not tell capitals from small letters. */
export async function recordsWith(files: readonly RecordFile[], texts: readonly string[], anyCase = process.platform === "win32"): Promise<{ hits: RecordFile[]; unreadable: number }> {
  // As JSON has them: a quote in a file name has a backslash before it there.
  const needles = [...new Set(texts)].map((wanted) => Buffer.from(JSON.stringify(wanted).slice(1, -1)));
  const hits = new Set<RecordFile>();
  let next = 0;
  let unreadable = 0;
  const worker = async () => {
    for (let file = files[next++]; file; file = files[next++]) {
      const found = await contains(file.file, needles, anyCase);
      if (found) hits.add(file);
      else if (found === undefined) unreadable += 1;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return { hits: files.filter((file) => hits.has(file)), unreadable };
}
