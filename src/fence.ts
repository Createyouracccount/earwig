import { type ChildProcess, execFile, spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readSync, statSync } from "node:fs";
import type { Server } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { printable } from "./store.js";
import type { ProcRef, RefusedEvent } from "./types.js";

/**
 * `--enforce`: the system lets the wrapped command, and everything it starts,
 * reach other machines through earwig only. So a program that ignores the proxy
 * variables is stopped as well. This file has the common part and the fence of
 * macOS, which is its built-in sandbox. The one of Linux is in fence-linux.ts.
 */
export interface Fence {
  /** Where the proxy has to listen, when the command cannot reach an address of this machine. */
  readonly server?: Server;
  /** Where the kernel lists the sockets behind the fence, when that is not with all the others. */
  readonly netDir?: string;
  /** True when refusals may be missing from the report. */
  readonly incomplete: boolean;
  /** The command line that runs `command` behind the fence. It becomes the command, so the process id is the command's own. */
  around(command: readonly string[]): string[];
  /** Waits for the last refusals to be reported, then clears away. */
  finish(): Promise<void>;
}

export interface FenceOptions {
  sessionId: string;
  rootPid: () => number | undefined;
  /** The command's name as the rest of the report has it. */
  rootLabel: string;
  attribution: boolean;
  cwd?: string;
  /** Milliseconds since 1970. */
  startedAt: number;
  /** The port of the proxy, when nothing else on this machine may be reached. */
  onlyPort?: () => number;
  emit: (event: RefusedEvent) => void;
}

/** Fails with the reason when there can be no fence here. */
export async function openFence(options: FenceOptions): Promise<Fence> {
  if (process.platform === "linux") return (await import("./fence-linux.js")).LinuxFence.open(options);
  const problem = await fenceProblem();
  if (problem) throw new Error(problem);
  const { sessionId, onlyPort, ...rest } = options;
  const tag = fenceTag(sessionId);
  const refusals = new RefusalWatcher({ ...rest, tag });
  await refusals.start();
  return {
    get incomplete() {
      return refusals.incomplete;
    },
    around: (command) => fenced(command, fenceProfile(tag, onlyPort?.())),
    finish: () => refusals.finish(),
  };
}

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const LOG = "/usr/bin/log";

export function fenceSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" || (platform === "darwin" && existsSync(SANDBOX_EXEC));
}

/** The text that marks a session's refusals in the system log. */
const fenceTag = (sessionId: string) => `earwig-${sessionId}`;

/** The rules, in the sandbox's own language; the last one that matches decides. */
export function fenceProfile(tag: string, onlyPort?: number): string {
  if (!/^[\w-]+$/.test(tag)) throw new Error("a sandbox tag can only have letters, digits, - and _");
  return [
    "(version 1)",
    "(allow default)",
    `(deny network-outbound (with message "${tag}"))`,
    `(allow network-outbound (remote ip "localhost:${onlyPort ?? "*"}"))`,
    "(allow network-outbound (remote unix-socket))",
    // Looking up a name sends it to a name server. A program that goes through earwig leaves that to earwig.
    `(deny network-outbound (literal "/private/var/run/mDNSResponder") (with message "${tag}"))`,
    // ps runs with the rights of root, and a sandbox lets no such program start. Agents use it all the time.
    '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
  ].join("\n");
}

function fenced(command: readonly string[], profile: string): string[] {
  return [SANDBOX_EXEC, "-p", profile, ...command];
}

function fenceProblem(): Promise<string | undefined> {
  return new Promise((done) => {
    execFile(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeout: 5000 }, (error) =>
      done(error ? "macOS refused to start a sandbox. earwig itself probably runs inside one already, and they cannot be nested" : undefined),
    );
  });
}

function interpreterOf(file: string): string | undefined {
  const start = Buffer.alloc(256);
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return undefined; // A program can be runnable without being readable.
  }
  try {
    const interpreter = /^#![ \t]*([^ \t\n\0]+)[ \t\n]/.exec(`${start.toString("utf8", 0, readSync(fd, start))}`)?.[1];
    return interpreter?.includes("\ufffd") ? undefined : interpreter; // A path that is not UTF-8 is left to the system.
  } finally {
    closeSync(fd);
  }
}

/** What starting `program` would run into. The sandbox tool has a status of its own for it, which would look like the command's. */
export function startProblem(program: string, path = "", cwd = process.cwd()): "ENOENT" | "EACCES" | undefined {
  const places = program.includes("/") ? [resolve(cwd, program)] : path.split(delimiter).map((dir) => join(resolve(cwd, dir), program));
  let found = false;
  for (const file of places) {
    try {
      if (!statSync(file).isFile()) {
        found ||= program.includes("/");
        continue;
      }
      found = true;
      accessSync(file, constants.X_OK);
      const interpreter = interpreterOf(file);
      return interpreter && !existsSync(resolve(cwd, interpreter)) ? "ENOENT" : undefined;
    } catch {
      // Not here, or not runnable. A later folder may have one that is.
    }
  }
  return found ? "EACCES" : "ENOENT";
}

interface Refusal {
  program: string;
  pid: number;
  kind: "connection" | "lookup";
  port?: number;
  count: number;
}

/** Reads a line of the system log such as `Sandbox: curl(812) deny(1) network-outbound remote:*:443`. */
export function parseRefusal(message: string): Refusal | undefined {
  const match = /^(?:(\d+) duplicate reports? for )?Sandbox: (.+)\((\d+)\) deny\(\d+\) network-outbound ?(.*)/.exec(message);
  if (!match) return undefined;
  const target = match[4] ?? "";
  const port = Number(/:(\d+)$/.exec(target)?.[1]);
  return {
    program: printable(match[2] as string),
    pid: Number(match[3]),
    kind: target.endsWith("/mDNSResponder") ? "lookup" : "connection",
    ...(port > 0 ? { port } : {}),
    count: Number(match[1] ?? 1),
  };
}

interface RefusalWatcherOptions extends Omit<FenceOptions, "sessionId" | "onlyPort"> {
  tag: string;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * After half a minute without a refusal, macOS (15.7) leaves about a second of
 * them out of its log, for programs that are not Apple's. So Node.js, which is
 * not Apple's, has one refused behind the same fence every few seconds, and
 * whenever earwig has to know that the log is up to date. None of this leaves
 * the machine, and 192.0.2.1 is an address for examples.
 */
const PROBE = `const net = require("node:net");
process.stdin.on("data", (ports) => { for (const port of String(ports).trim().split("\\n")) net.connect(Number(port), "192.0.2.1").on("error", () => {}).on("connect", () => process.exit(1)); }).on("end", () => process.exit());`;
const PROBE_EVERY_MS = 5000;

/** Follows the system log for what the fence refused. The log has the program and the port, not the address, and leaves out repeats that follow closely. */
class RefusalWatcher {
  incomplete = false;
  private reader: ChildProcess | undefined;
  private prober: ChildProcess | undefined;
  private timer: NodeJS.Timeout | undefined;
  private rest = "";
  private ending = false;
  /** The port tells the probes apart. */
  private lastProbe = 0;
  private lastSeen = 0;

  constructor(private readonly options: RefusalWatcherOptions) {}

  /** Resolves once refusals are known to arrive, or after three seconds without one. */
  async start(): Promise<void> {
    const reader = [LOG, "stream", "--style", "ndjson", "--predicate", `processID == 0 AND eventMessage CONTAINS "${this.options.tag}"`];
    const lost = () => {
      if (!this.ending) this.incomplete = true;
    };
    // Detached, or a Ctrl-C meant for the command would end them. They end with their pipe, however earwig ended.
    this.reader = spawn("/bin/sh", ["-c", '"$@" & read _; kill $!', "sh", ...reader], { stdio: ["pipe", "pipe", "ignore"], detached: true });
    this.reader.stdout?.setEncoding("utf8").on("end", lost).on("data", (text: string) => this.take(text));
    const [file, ...args] = fenced([process.execPath, "-e", PROBE], fenceProfile(this.options.tag)) as [string, ...string[]];
    this.prober = spawn(file, args, { stdio: ["pipe", "ignore", "ignore"], detached: true, env: {} });
    for (const child of [this.reader, this.prober]) {
      child.on("error", lost).on("exit", lost);
      child.stdin?.on("error", () => {});
    }
    if (!(await this.upToDate(3000))) this.incomplete = true;
    this.timer = setInterval(() => {
      if (this.lastSeen !== this.lastProbe) this.incomplete = true;
      this.probe();
    }, PROBE_EVERY_MS);
    this.timer.unref();
  }

  private probe(): number {
    this.lastProbe = (this.lastProbe % 65535) + 1;
    this.prober?.stdin?.write(`${this.lastProbe}\n`);
    return this.lastProbe;
  }

  /** Whether the log tells of an attempt made now. It is in order, so what came before has arrived then, too. */
  private async upToDate(limitMs: number): Promise<boolean> {
    const until = Date.now() + limitMs;
    while (Date.now() < until && !this.incomplete) {
      const probe = this.probe();
      for (const again = Date.now() + 100; Date.now() < again; await pause(5)) if (this.lastSeen === probe) return true;
    }
    return false;
  }

  private take(text: string): void {
    const lines = (this.rest + text).split("\n");
    this.rest = lines.pop() ?? "";
    for (const line of lines) {
      let message: unknown;
      let at: number;
      try {
        const entry = JSON.parse(line) as { eventMessage?: unknown; timestamp?: unknown };
        message = entry.eventMessage;
        // "2026-12-27 21:16:55.874598+0900": when it was refused, a little before the log tells it.
        at = Date.parse(String(entry.timestamp).replace(" ", "T").replace(/(\d\d)(\d\d)$/, "$1:$2"));
      } catch {
        continue; // The heading that `log` prints first.
      }
      const refusal = typeof message === "string" ? parseRefusal(message) : undefined;
      if (!refusal) continue;
      if (refusal.pid === this.prober?.pid) {
        this.lastSeen = refusal.port ?? 0;
        continue;
      }
      const { rootPid, rootLabel, attribution, startedAt, emit } = this.options;
      const label = refusal.pid === rootPid() ? rootLabel : refusal.program;
      const proc: ProcRef = { pid: refusal.pid, label, chain: [label] };
      emit({ type: "refused", t: Math.max(0, (Number.isNaN(at) ? Date.now() : Math.round(at)) - startedAt), kind: refusal.kind, ...(refusal.port ? { port: refusal.port } : {}), count: refusal.count, ...(attribution ? { proc } : {}) });
    }
  }

  async finish(): Promise<void> {
    clearInterval(this.timer);
    if (!(await this.upToDate(1500))) this.incomplete = true;
    this.ending = true;
    const ended = [this.reader, this.prober].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once("exit", () => resolve());
          child.stdin?.end();
        }),
    );
    await Promise.race([Promise.all(ended), new Promise((resolve) => setTimeout(resolve, 500).unref())]);
    this.reader?.stdout?.destroy();
    this.reader?.unref();
    this.prober?.unref();
  }
}
