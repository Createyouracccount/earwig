import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { descendantsOf, readProcessTable } from "./attribution.js";
import { readRecord, recordRoots, type ToolCall } from "./records.js";
import { printable, type Session } from "./store.js";
import type { AgentEvent } from "./types.js";

/**
 * What the agent did while earwig watched the network: which tool, on which
 * file, and how much text went back to the model. It comes from the agent's own
 * record, of which the session log only keeps the name.
 */

export type StepKind = "read" | "command" | "write" | "other";

export interface AgentStep {
  /** Milliseconds since the start of the earwig session. */
  t: number;
  /** When the tool had answered, on the same clock. */
  end?: number;
  tool: string;
  kind: StepKind;
  /** The file, program or host the tool was used on, by name only. */
  target?: string;
  /** Bytes of text that went back to the model. */
  returned?: number;
  media?: boolean;
  failed?: boolean;
  subagent?: boolean;
}

const KINDS: Array<[RegExp, StepKind]> = [
  [/^(Read|NotebookRead|Grep|Glob|LS)$/, "read"],
  [/^(Bash|PowerShell|shell|exec|exec_command|local_shell)$/, "command"],
  [/^(Write|Edit|MultiEdit|NotebookEdit|apply_patch)$/, "write"],
];

const kindOf = (tool: string): StepKind => KINDS.find(([pattern]) => pattern.test(tool))?.[1] ?? "other";

/** What a tool was used on, by name. Never a whole command or address, which can hold secrets. */
export function targetOf(call: Pick<ToolCall, "tool" | "input" | "fields">): string | undefined {
  const { file_path, notebook_path, path, url, command } = call.fields;
  for (const place of [file_path, notebook_path, path]) if (typeof place === "string" && place) return printable(basename(place));
  if (typeof url === "string") return URL.canParse(url) ? printable(new URL(url).hostname) : undefined;
  if (kindOf(call.tool) !== "command") return undefined;
  if (Array.isArray(command)) {
    const [shell, option, script] = command.map(String);
    if (!shell) return undefined;
    // Anything but a shell with a script is a program and its arguments, which are left out.
    if (!/^(?:ba|z|da|k)?sh(?:\.exe)?$/i.test(basename(shell)) || !/^-\w*c$/.test(option ?? "") || !script) return printable(basename(shell));
    return programIn(script);
  }
  // Codex can wrap commands in a script of its own: tools.exec_command({cmd:"git status"}).
  const wrapped = /\bexec_command\(\{\s*"?cmd"?:\s*("(?:[^"\\]|\\.)*")/.exec(call.input)?.[1];
  if (wrapped) {
    try {
      return programIn(JSON.parse(wrapped) as string);
    } catch {
      return undefined;
    }
  }
  return typeof command === "string" ? programIn(command) : undefined;
}

/** The program that a shell command starts with, if that is plain to see. */
function programIn(line: string): string | undefined {
  const program = /^\s*(?:cd\s[^&;|\n]*(?:&&|;|\n)\s*)?(?:\w+=\S*\s+)*([\w./+-]+)(?=\s|$|;)/.exec(line)?.[1];
  return program ? printable(basename(program)) : undefined;
}

/** Windows has the user's folder under another name, and a shell there may set HOME to something else. */
const homeOf = (env: NodeJS.ProcessEnv) => (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
export const claudeHome = (env: NodeJS.ProcessEnv) => env.CLAUDE_CONFIG_DIR || join(homeOf(env), ".claude");

interface AgentWatcherOptions {
  rootPid: () => number | undefined;
  env: NodeJS.ProcessEnv;
  now: () => number;
  emit: (event: AgentEvent) => void;
  /** Take these processes instead of the command's: sessions that earwig did not start, once they have come through it. */
  joined?: ReadonlySet<number>;
  intervalMs?: number;
}

/** Notices when the wrapped command is Claude Code, or starts it. A running one has a file named after its process id, with the name of its session in it. */
export class AgentWatcher {
  private readonly dir: string;
  /** Process id -> whether it belongs to the wrapped command. */
  private readonly known = new Map<number, boolean>();
  private readonly told = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private looking: Promise<void> | undefined;

  constructor(private readonly options: AgentWatcherOptions) {
    this.dir = join(claudeHome(options.env), "sessions");
  }

  private async pids(): Promise<number[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    return names.flatMap((name) => (/^\d+\.json$/.test(name) ? [Number.parseInt(name, 10)] : []));
  }

  /** Call before the command starts: sessions that run already are not its own. */
  async prepare(): Promise<void> {
    for (const pid of await this.pids()) this.known.set(pid, false);
  }

  start(): void {
    this.timer = setInterval(() => void this.look(), this.options.intervalMs ?? 500);
    this.timer.unref();
  }

  private look(): Promise<void> {
    this.looking ??= this.lookOnce().finally(() => (this.looking = undefined));
    return this.looking;
  }

  private async lookOnce(): Promise<void> {
    const root = this.options.rootPid();
    if (root === undefined) return;
    const pids = await this.pids();
    const { joined } = this.options;
    if (joined) {
      for (const pid of pids) if (joined.has(pid)) this.tell((await this.session(pid))?.sessionId);
      return;
    }
    // A process id can be used again, even by the command itself.
    if (pids.includes(root)) this.known.set(root, true);
    const strangers = pids.filter((pid) => !this.known.has(pid));
    if (strangers.length) {
      const family = descendantsOf(await readProcessTable(), root);
      for (const pid of strangers) this.known.set(pid, family.has(pid));
    }
    for (const pid of pids.filter((pid) => this.known.get(pid))) this.tell((await this.session(pid))?.sessionId);
  }

  private async session(pid: number): Promise<{ sessionId?: unknown } | undefined> {
    try {
      return JSON.parse(await readFile(join(this.dir, `${pid}.json`), "utf8")) as { sessionId?: unknown };
    } catch {
      return undefined; // Being written, or gone again.
    }
  }

  private tell(record: unknown): void {
    // The name becomes part of a path later on. It changes when the user starts over inside the agent.
    if (typeof record !== "string" || !/^[\w-]{8,64}$/.test(record) || this.told.has(record)) return;
    this.told.add(record);
    this.options.emit({ type: "agent", t: this.options.now(), agent: "claude-code", record });
  }

  async finish(): Promise<void> {
    clearInterval(this.timer);
    await this.looking;
    await this.look();
  }
}

/** A session's own record and those of the helpers it started. */
async function recordFiles(id: string, dir: string): Promise<Array<{ file: string; subagent: boolean }>> {
  const files: Array<{ file: string; subagent: boolean }> = [];
  for (const project of await readdir(dir).catch(() => [] as string[])) {
    const own = join(dir, project);
    const names = await readdir(own).catch(() => [] as string[]);
    if (names.includes(`${id}.jsonl`)) files.push({ file: join(own, `${id}.jsonl`), subagent: false });
    if (!names.includes(id)) continue;
    const helpers = await readdir(join(own, id, "subagents"), { recursive: true }).catch(() => [] as string[]);
    files.push(...helpers.filter((name) => name.endsWith(".jsonl")).map((name) => ({ file: join(own, id, "subagents", name), subagent: true })));
  }
  return files;
}

/** In order. Empty when no agent was recognised or its record is gone. */
export async function loadSteps(session: Session, env: NodeJS.ProcessEnv = process.env): Promise<AgentStep[]> {
  const startedAt = Date.parse(session.header.startedAt);
  // The last steps can be stamped a moment after the command ended, and a session without an end may still be running.
  const until = session.end ? session.end.t + 2000 : Infinity;
  const [root] = recordRoots(env, homeOf(env));
  const steps: AgentStep[] = [];
  const seen = new Set<string>();
  for (const id of new Set(session.agents.map((event) => event.record))) {
    for (const { file, subagent } of await recordFiles(id, root?.dir ?? "")) {
      // Only the calls since the start of this run are kept: a session that goes on for days has a large record.
      const record = await readRecord("claude-code", file, startedAt);
      for (const call of record.calls) {
        const t = call.at - startedAt;
        // A session that was taken up again has steps from before this run.
        if (t < 0 || t > until || seen.has(call.id)) continue;
        seen.add(call.id);
        const target = targetOf(call);
        steps.push({
          t,
          ...(call.answeredAt !== undefined ? { end: Math.max(t, call.answeredAt - startedAt) } : {}),
          tool: printable(call.tool),
          kind: kindOf(call.tool),
          ...(target ? { target } : {}),
          ...(call.output !== undefined ? { returned: Buffer.byteLength(call.output) } : {}),
          ...(call.media ? { media: true } : {}),
          ...(call.failed ? { failed: true } : {}),
          ...(subagent ? { subagent: true } : {}),
        });
      }
    }
  }
  return steps.sort((a, b) => a.t - b.t);
}

export function stepsNote(steps: readonly AgentStep[]): string | undefined {
  if (steps.length === 0) return undefined;
  const tools = new Map<string, number>();
  for (const step of steps) tools.set(step.tool, (tools.get(step.tool) ?? 0) + 1);
  const top = [...tools].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const named = top.slice(0, 5).map(([tool, count]) => (count > 1 ? `${tool} ×${count}` : tool));
  return `Claude Code made ${steps.length} tool ${steps.length === 1 ? "call" : "calls"} meanwhile (${named.join(", ")}${top.length > 5 ? ", …" : ""}). \`earwig report --html <file>\` shows them on one timeline with the connections.`;
}
