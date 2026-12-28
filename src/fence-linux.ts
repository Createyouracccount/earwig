import { type ChildProcess, execFile, spawn } from "node:child_process";
import type { Socket } from "node:dgram";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Attributor } from "./attribution.js";
import type { Fence, FenceOptions } from "./fence.js";
import { canonicalHost } from "./host.js";
import { printable } from "./store.js";
import type { ProcRef } from "./types.js";

/**
 * `--enforce` on Linux: the command gets a network namespace with nothing in it
 * but a loopback address. earwig listens on it, so it is the only way to other
 * machines. No administrator is needed: `bwrap` (bubblewrap) makes the
 * namespace, and `nsenter` (util-linux) enters it and becomes the command, so
 * the process id is the command's own.
 *
 * The kernel only counts attempts to go elsewhere, and does not say whose they
 * were. But most programs look up a name first, and there earwig is the name
 * server: it refuses to answer, and knows the name and, as a rule, who asked for it.
 */

const HELPER = fileURLToPath(new URL("./fence-inside.js", import.meta.url));
/** Names earwig as the name server. Not a temporary file: nothing can be mounted over a file whose original is gone, and another sandbox in there may want to. */
const SETTINGS = fileURLToPath(new URL("../../fence/resolv.conf", import.meta.url));
/** Where programs of the system take questions about names, which they would answer from outside the fence. */
const RESOLVERS = ["/run/systemd/resolve", "/run/nscd", "/run/avahi-daemon"];
const START_MS = 10_000;
const COUNT_EVERY_MS = 500;
/** A program asks for IPv4 and IPv6 addresses separately, and asks again when it gets none. */
const SAME_QUESTION_MS = 2000;

function findTool(name: string, path = process.env.PATH ?? ""): string | undefined {
  for (const dir of [...path.split(delimiter), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    const file = join(dir || ".", name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/** The name in a DNS query, or undefined when it cannot be read. */
export function askedName(query: Buffer): string | undefined {
  const labels: string[] = [];
  let at = 12;
  while (at < query.length) {
    const length = query[at] as number;
    if (length === 0) return canonicalHost(labels.join("."));
    if (length > 63 || at + 1 + length > query.length) return undefined;
    labels.push(query.toString("latin1", at + 1, at + 1 + length));
    at += 1 + length;
  }
  return undefined;
}

export function refusal(query: Buffer): Buffer | undefined {
  // Too short to be one, or itself an answer.
  if (query.length < 12 || (query[2] as number) & 0x80) return undefined;
  const answer = Buffer.from(query);
  answer[2] = (answer[2] as number) | 0x80; // An answer,
  answer[3] = 5; // with the status REFUSED.
  return answer;
}

/** Attempts that found no route, from /proc/<pid>/net/snmp (a line of counter names above each line of values) and snmp6. */
export function unreachable(snmp: string, snmp6: string): number {
  const [names, values] = snmp.split("\n").filter((line) => line.startsWith("Ip:")).map((line) => line.trim().split(/\s+/));
  const v4 = Number(values?.[names?.indexOf("OutNoRoutes") ?? -1]) || 0;
  return v4 + Number(/^Ip6OutNoRoutes\s+(\d+)/m.exec(snmp6)?.[1] ?? 0);
}

function explain(output: string): string {
  const said = printable(output.trim().split("\n").pop() ?? "").replace(/^bwrap: /, "").replace(/\.$/, "");
  const restricted = existsSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") && readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() !== "0";
  const hint = restricted
    ? ". This system lets a program do that only if an AppArmor profile says so; docs/enforce.md in earwig's repository has the one for bwrap"
    : ". Inside a container this is usually forbidden";
  return `bwrap could not make a network for the command${said ? ` (${said})` : ""}${hint}`;
}

type Told = { pid?: number; ready?: true };

/** Starts the helper (fence-inside.ts) by way of `command`, and resolves with what it handed over. */
function startHelper(command: readonly string[], parts: string[], cwd?: string): Promise<{ child: ChildProcess; pid?: number; server?: Server; names?: Socket }> {
  return new Promise((resolve, reject) => {
    const [file = "", ...args] = [...command, process.execPath, HELPER, ...parts];
    // The command starts in the folder that this process is in. Detached, or a Ctrl-C meant for the command would end it.
    const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe", "ipc"], detached: true, env: {}, cwd });
    const got: { child: ChildProcess; pid?: number; server?: Server; names?: Socket } = { child };
    let output = "";
    const timer = setTimeout(() => fail("it did not answer in time"), START_MS);
    const fail = (why: string) => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new Error(why));
    };
    child.stderr?.setEncoding("utf8").on("data", (text: string) => (output += text));
    child.once("error", (error) => fail(error.message));
    child.once("close", () => fail(output));
    child.on("message", (message: Told, handle) => {
      if (message.pid !== undefined) {
        got.pid = message.pid;
        got.server = handle as Server;
      } else if (handle) got.names = handle as Socket;
      if (!message.ready) return;
      clearTimeout(timer);
      child.removeAllListeners("close");
      resolve(got);
    });
  });
}

export class LinuxFence implements Fence {
  incomplete: boolean;
  readonly server: Server;
  readonly netDir: string;
  private readonly timer: NodeJS.Timeout;
  private readonly attributor: Attributor;
  private counted = 0;
  private counting = Promise.resolve();
  private readonly asked = new Map<string, number>();
  private readonly answering = new Set<Promise<void>>();
  private ending = false;

  private constructor(
    private readonly options: FenceOptions,
    private readonly enter: readonly string[],
    private readonly helper: ChildProcess,
    pid: number,
    server: Server,
    private readonly names: Socket | undefined,
  ) {
    this.server = server;
    this.netDir = `/proc/${pid}/net`;
    this.attributor = new Attributor({ rootPid: options.rootPid, proxyPort: () => 0, netDir: this.netDir });
    // Without a name server in there, lookups fail as well, but nobody hears of them.
    this.incomplete = !names;
    helper.on("exit", () => (this.incomplete ||= !this.ending));
    names?.on("error", () => (this.incomplete = true));
    names?.on("message", (query, from) => {
      const work = this.answer(query, from.port, from.address).finally(() => this.answering.delete(work));
      this.answering.add(work);
    });
    this.timer = setInterval(() => void this.count(), COUNT_EVERY_MS);
    this.timer.unref();
  }

  static async open(options: FenceOptions): Promise<LinuxFence> {
    const [bwrap, nsenter] = [findTool("bwrap"), findTool("nsenter")];
    if (!bwrap) throw new Error("it needs bubblewrap, which is not installed. Nearly every distribution has it as the package `bubblewrap`");
    if (!nsenter) throw new Error("it needs `nsenter`, which is not installed. It is in the package `util-linux`");
    const resolvers = RESOLVERS.filter((path) => existsSync(path)).flatMap((path) => ["--tmpfs", path]);
    const settings: string[] = [];
    try {
      settings.push("--ro-bind", SETTINGS, realpathSync("/etc/resolv.conf"));
    } catch {
      // Without the file, programs ask 127.0.0.1 anyway.
    }
    const make = [bwrap, "--dev-bind", "/", "/", "--unshare-user", "--unshare-net", "--die-with-parent", "--cap-add", "CAP_NET_BIND_SERVICE", ...resolvers, ...settings, "--"];
    const first = await startHelper(make, ["proxy"], options.cwd).catch((error: Error) => {
      throw new Error(explain(error.message));
    });
    if (first.pid === undefined || !first.server) throw new Error("the helper behind the fence gave no socket");
    const into = [nsenter, "-t", String(first.pid), "-U", "--preserve-credentials", "-n", "-m"];
    const enter = [...into, "--wd", "--"];
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(nsenter, [...enter.slice(1), "true"], { timeout: START_MS, env: { PATH: "/usr/bin:/bin" } }, (error, _out, said) => (error ? reject(new Error(`nsenter could not start a program in it (${printable(said.trim().split("\n")[0] ?? "")})`)) : resolve()));
      });
      // Where AppArmor confines what bwrap starts, only a program that came in this way may take the port of a name server.
      const names = first.names ?? (await startHelper([...into, "--keep-caps", "--"], []).then((second) => (second.child.disconnect(), second.names), () => undefined));
      return new LinuxFence(options, enter, first.child, first.pid, first.server, names);
    } catch (error) {
      first.child.kill("SIGKILL");
      first.server.close();
      first.names?.close();
      throw error;
    }
  }

  around(command: readonly string[]): string[] {
    return [...this.enter, ...command];
  }

  /** Refuses to look up a name, and records who wanted to know it. */
  private async answer(query: Buffer, port: number, address: string): Promise<void> {
    const reply = refusal(query);
    if (!reply) return;
    // The answer comes last: a program that has it may be gone the next moment.
    const { attribution, emit, startedAt } = this.options;
    const proc = attribution ? await this.attributor.lookupSender(port) : undefined;
    const host = askedName(query);
    const key = `${proc?.pid ?? ""} ${host ?? ""}`;
    const now = Date.now();
    if (now - (this.asked.get(key) ?? -Infinity) > SAME_QUESTION_MS) {
      emit({ type: "refused", t: now - startedAt, kind: "lookup", ...(host ? { host } : {}), count: 1, ...(proc ? { proc: this.named(proc) } : {}) });
    }
    this.asked.set(key, now);
    if (!this.ending) this.names?.send(reply, port, address, () => {});
  }

  private named(proc: ProcRef): ProcRef {
    const { rootPid, rootLabel } = this.options;
    return proc.pid === rootPid() && proc.label === "nsenter" ? { pid: proc.pid, label: rootLabel, chain: [rootLabel] } : proc;
  }

  /** Records the attempts counted since the last time. One look after the other, or some would be counted twice. */
  private count(): Promise<void> {
    this.counting = this.counting.then(async () => {
      try {
        const [snmp, snmp6] = await Promise.all([readFile(`${this.netDir}/snmp`, "utf8"), readFile(`${this.netDir}/snmp6`, "utf8").catch(() => "")]);
        const counted = unreachable(snmp, snmp6);
        const count = counted - this.counted;
        this.counted = counted;
        if (count > 0) this.options.emit({ type: "refused", t: Date.now() - this.options.startedAt, kind: "connection", count });
      } catch {
        this.incomplete = true;
      }
    });
    return this.counting;
  }

  async finish(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([this.count(), ...this.answering]);
    this.ending = true;
    this.names?.close();
    this.server.close(); // For when the proxy never got to take it over.
    const { helper } = this;
    if (helper.exitCode !== null || helper.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const late = setTimeout(() => helper.kill("SIGKILL"), 500);
      helper.once("exit", () => (clearTimeout(late), resolve()));
      if (helper.connected) helper.disconnect();
    });
    helper.stderr?.destroy();
  }
}
