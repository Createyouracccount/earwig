import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { Attributor, programName } from "./attribution.js";
import { directScanSupported, DirectWatcher } from "./direct.js";
import { canonicalHost, isLoopbackHost, lowerAscii } from "./host.js";
import { type Catalog, loadBundledCatalog, TELEMETRY_OFF } from "./catalog.js";
import { type Fence, fenceSupported, openFence, startProblem } from "./fence.js";
import { inForeground, leftBehind, processesNow, stillRunning } from "./job.js";
import { LockError, type LockFile, readLock } from "./lock.js";
import { Policy } from "./policy.js";
import { EgressProxy, type Upstreams } from "./proxy.js";
import { AgentWatcher } from "./steps.js";
import { type Session, SessionWriter, newSessionId, printable } from "./store.js";
import { type SessionSummary, summarize } from "./summary.js";
import type { SessionEvent, SessionHeader } from "./types.js";
import { windowsLaunch } from "./windows.js";

export function earwigVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

// Not "[::1]", which some clients look for: Python's httpx, and with it the Anthropic SDK, refuses
// to start with a bracket in the list. A request for [::1] that comes to earwig is let through.
const LOOPBACK = ["localhost", "127.0.0.1", "::1"];

/** One NO_PROXY entry: `*`, or a host in canonical spelling with an optional port, or an address range. */
interface NoProxyEntry {
  all: boolean;
  host: string;
  port?: number;
  /** Prefix length of a range written as `127.0.0.0/8`; `host` is then its first address. */
  prefix?: number;
}

function parseNoProxyEntry(raw: string): NoProxyEntry | undefined {
  let entry = raw.trim();
  if (!entry) return undefined;
  if (entry === "*") return { all: true, host: "*" };
  const range = /^\[?([0-9a-f:.]+)\]?\/(\d{1,3})$/i.exec(entry);
  if (range) {
    const address = canonicalHost(range[1] as string);
    const family = address ? isIP(address) : 0;
    // An IPv4-mapped address (::ffff:127.0.0.0) is IPv4 in canonical spelling, without the 96 bits of the mapping.
    const prefix = Number(range[2]) - (family === 4 && (range[1] as string).includes(":") ? 96 : 0);
    if (address && family && prefix >= 0 && prefix <= (family === 4 ? 32 : 128)) return { all: false, host: address, prefix };
  }
  let port: number | undefined;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed) {
    entry = bracketed[1] as string;
    if (bracketed[2]) port = Number(bracketed[2]);
  } else if (entry.indexOf(":") === entry.lastIndexOf(":")) {
    // Exactly one colon means name:port. More than one is a bare IPv6 literal.
    const withPort = /^(.*):(\d+)$/.exec(entry);
    if (withPort) {
      entry = withPort[1] as string;
      port = Number(withPort[2]);
    }
  }
  // Canonical spelling, so `[0:0:0:0:0:0:0:1]` covers `::1`.
  entry = entry.replace(/^\*?\./, "");
  const host = canonicalHost(entry) ?? lowerAscii(entry);
  return port === undefined ? { all: false, host } : { all: false, host, port };
}

/** True for an entry that excludes loopback and nothing else. */
function isLoopbackOnly(entry: NoProxyEntry): boolean {
  if (entry.all || !isLoopbackHost(entry.host)) return false;
  if (entry.prefix === undefined) return true;
  return isIP(entry.host) === 4 ? entry.prefix >= 8 : entry.prefix === 128;
}

function inRange(entry: NoProxyEntry, address: string): boolean {
  const family = isIP(address);
  if (entry.prefix === undefined || !family || family !== isIP(entry.host)) return false;
  const list = new BlockList();
  list.addSubnet(entry.host, entry.prefix, family === 4 ? "ipv4" : "ipv6");
  return list.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** Sets every common spelling of the proxy variables, because tools disagree on which one they read. */
export function buildProxyEnv(base: NodeJS.ProcessEnv, port: number, sessionId: string, proxyLocalhost: boolean): NodeJS.ProcessEnv {
  const url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[name] = url;
    env[name.toLowerCase()] = url;
  }
  // Loopback stays direct by default, for local dev servers, OAuth callbacks and MCP servers.
  // Every other exclusion is taken away: its hosts would go round --block and --frozen. earwig
  // itself still honours the list when it uses a parent proxy (see upstreamsFromEnv).
  const existing = (base.NO_PROXY ?? base.no_proxy ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const loopbackOnly = existing.filter((entry) => {
    const parsed = parseNoProxyEntry(entry);
    return parsed !== undefined && isLoopbackOnly(parsed);
  });
  // For a program that hands its requests to the proxy itself, Node would proxy the connection to earwig too.
  const noProxy = proxyLocalhost ? [`127.0.0.1:${port}`] : [...new Set([...loopbackOnly, ...LOOPBACK])];
  env.NO_PROXY = noProxy.join(",");
  env.no_proxy = env.NO_PROXY;
  // Node.js only honours the proxy variables when asked to (22.21+ / 24.5+).
  env.NODE_USE_ENV_PROXY = "1";
  env.EARWIG_SESSION = sessionId;
  return env;
}

/** An entry `example.com`, `.example.com` or `*.example.com` covers the name and its subdomains. One with a `:port` covers that port only. */
export function noProxyMatches(noProxy: string, host: string, port?: number): boolean {
  const wanted = canonicalHost(host) ?? lowerAscii(host);
  for (const raw of noProxy.split(",")) {
    const entry = parseNoProxyEntry(raw);
    if (!entry) continue;
    if (entry.all) return true;
    if (entry.prefix !== undefined) {
      if (inRange(entry, wanted)) return true;
      continue;
    }
    if (entry.port !== undefined && port !== undefined && entry.port !== port) continue;
    if (wanted === entry.host) return true;
    // Suffix matching is for DNS names; part of an IP address is not a domain.
    if (!isIP(entry.host) && wanted.endsWith(`.${entry.host}`)) return true;
  }
  return false;
}

/** Parent proxies from before earwig started. earwig takes over their variables, so it has to keep sending traffic the way those said. */
export function upstreamsFromEnv(env: NodeJS.ProcessEnv): { upstream: Upstreams; ignored: string[] } {
  const ignored: string[] = [];
  const parse = (raw: string | undefined): URL | undefined => {
    if (!raw) return undefined;
    try {
      // `proxy.corp:8080` without a scheme is common, and curl, git and Python take it as http.
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
      if (url.protocol === "http:") return url;
    } catch {
      // Falls through to "ignored".
    }
    if (!ignored.includes(raw)) ignored.push(raw);
    return undefined;
  };
  const all = env.ALL_PROXY || env.all_proxy;
  const upstream: Upstreams = {};
  const tunnel = parse(env.HTTPS_PROXY || env.https_proxy || all);
  const http = parse(env.HTTP_PROXY || env.http_proxy || all);
  if (tunnel) upstream.tunnel = tunnel;
  if (http) upstream.http = http;
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? "";
  if ((tunnel || http) && noProxy) upstream.bypass = (host, port) => noProxyMatches(noProxy, host, port);
  return { upstream, ignored };
}

export interface RunOptions {
  command: string[];
  block?: string[];
  allow?: string[];
  frozen?: boolean;
  lockfile: string;
  attribution?: boolean;
  /** Look for connections that go around the proxy. On by default where the platform allows it. */
  directScan?: boolean;
  proxyLocalhost?: boolean;
  /** Have the system refuse every way to the network except through earwig. */
  enforce?: boolean;
  /** Tell the command, and what it starts, to send no telemetry. */
  telemetryOff?: boolean;
  catalog?: Catalog;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  cwd?: string;
  sessionsDir?: string;
  /** The folder whose Claude Code sessions get the proxy from their settings. `command` only keeps those settings; the sessions are not its children. */
  attachedTo?: string;
  onEvent?: (event: SessionEvent) => void;
  /** Fail before starting when there is no lockfile to compare against. */
  requireLock?: boolean;
  /** Fail when the lockfile cannot be read, even if nothing depends on it. Otherwise that is only a warning. */
  strictLock?: boolean;
  warn?: (message: string) => void;
}

/** The signals that a key press sends to the whole foreground job. */
const FROM_KEYBOARD: readonly NodeJS.Signals[] = ["SIGINT", "SIGQUIT"];

export interface RunResult {
  /** The command's own, or 128 plus the number of the signal that ended it. */
  exitCode: number;
  signal?: NodeJS.Signals;
  sessionFile: string;
  session: Session;
  summary: SessionSummary;
}

function redactProxy(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "(unparseable value)";
  }
}

/** Carries the exit status a shell would give: 127 for not found, 126 for not runnable. */
export class CommandNotStarted extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

function notStarted(program: string, error: NodeJS.ErrnoException): CommandNotStarted {
  if (error.code === "ENOENT" && program.includes("/") && existsSync(program)) return new CommandNotStarted(`cannot run ${program}: the interpreter named in its first line was not found`, 126);
  if (error.code === "ENOENT") return new CommandNotStarted(`command not found: ${program}`, 127);
  if (error.code === "EACCES") return new CommandNotStarted(`cannot run ${program}: permission denied (is it executable?)`, 126);
  return new CommandNotStarted(`cannot run ${program}: ${error.message}`, 126);
}

/** Runs a command behind the egress proxy and returns what it talked to. */
export async function runWrapped(options: RunOptions): Promise<RunResult> {
  const [program] = options.command;
  if (!program) throw new Error("no command given");
  const baseEnv = options.env ?? process.env;
  const warn = options.warn ?? (() => {});
  const catalog = options.catalog ?? loadBundledCatalog();
  let lock: LockFile | undefined;
  try {
    lock = readLock(options.lockfile);
  } catch (error) {
    if (!(error instanceof LockError) || options.frozen || options.requireLock || options.strictLock) throw error;
    warn(`${error.message} This run goes on without it, so no host is marked as new.`);
  }
  if (options.strictLock && !lock && !options.frozen && !options.requireLock) throw new LockError(`${options.lockfile} does not exist`);
  if ((options.frozen || options.requireLock) && !lock) {
    const flag = options.frozen ? "--frozen" : "--fail-on-new";
    throw new Error(`${flag} needs a lockfile, and ${options.lockfile} does not exist. Run \`earwig lock\` after a normal session first.`);
  }
  const policy = new Policy({
    block: options.block,
    allow: options.allow,
    frozen: options.frozen,
    lockedHosts: lock ? Object.keys(lock.hosts) : undefined,
    loopbackExempt: !options.proxyLocalhost,
  });

  if (options.enforce) {
    if (!fenceSupported()) throw new Error(`--enforce is not available on ${process.platform}`);
    const code = startProblem(program, baseEnv.PATH, options.cwd);
    if (code) throw notStarted(program, Object.assign(new Error(code), { code }));
  }

  // With attach, only the process that made a connection tells whether it belongs to a session.
  const directScan = options.directScan !== false && !(options.attachedTo !== undefined && options.attribution === false);
  const startedAt = Date.now();
  const header: SessionHeader = {
    type: "session",
    v: 1,
    id: newSessionId(new Date(startedAt)),
    startedAt: new Date(startedAt).toISOString(),
    command: options.attachedTo === undefined ? printable(programName(program)) : "claude (attached)",
    earwig: earwigVersion(),
    platform: process.platform,
    directScan: directScan && directScanSupported(),
    ...(options.proxyLocalhost ? { proxyLocalhost: true } : {}),
    ...(options.enforce ? { enforced: true } : {}),
    ...(policy.blockedCategories.length ? { blockedCategories: policy.blockedCategories } : {}),
    ...(options.telemetryOff ? { optedOut: ["telemetry"] } : {}),
    pid: process.pid,
  };
  let childPid: number | undefined;
  let writer: SessionWriter;
  let proxy: EgressProxy;
  let fence: Fence | undefined;
  /** With attach: the process ids of the sessions that have come through earwig, themselves or with a program they started. */
  const joined = options.attachedTo === undefined ? undefined : new Set<number>();
  let watcher: DirectWatcher | undefined;
  const cameThrough = (pid: number) => {
    joined?.add(pid);
    watcher?.join(pid);
  };
  const emit = (event: Exclude<SessionEvent, SessionHeader>) => {
    writer.write(event);
    options.onEvent?.(event);
  };
  if (options.enforce) {
    fence = await openFence({
      sessionId: header.id,
      rootPid: () => childPid,
      rootLabel: header.command,
      attribution: options.attribution !== false,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      startedAt,
      // Without --proxy-localhost the rest of this machine stays within reach, as it does for the proxy.
      ...(options.proxyLocalhost ? { onlyPort: () => proxy.port } : {}),
      emit,
    }).catch((error: Error) => {
      throw new Error(`--enforce cannot work here: ${error.message}.`);
    });
  }
  try {
    writer = new SessionWriter(header, options.sessionsDir);
  } catch (error) {
    await fence?.finish();
    throw error;
  }
  const now = () => Date.now() - startedAt;

  const { upstream, ignored } = upstreamsFromEnv(baseEnv);
  // Only the scheme and host are printed: proxy URLs often carry a password.
  for (const raw of ignored) warn(`existing proxy ${redactProxy(raw)} is not an http:// proxy; earwig will connect directly instead.`);

  const netDir = fence?.netDir;
  const attributor =
    options.attribution === false ? undefined : new Attributor({ rootPid: () => childPid, proxyPort: () => proxy.port, ...(joined ? { onAgent: cameThrough } : {}), ...(netDir ? { netDir } : {}) });
  proxy = new EgressProxy({
    upstream,
    hooks: {
      classify: (host) => catalog.classify(host),
      decide: (host, category) => policy.decide(host, category),
      attribute: attributor?.supported ? (port) => attributor.lookup(port) : undefined,
      emit,
      now,
    },
  });
  const agents = new AgentWatcher({ rootPid: () => childPid, env: baseEnv, now, emit, ...(joined ? { joined } : {}) });
  const [port, before] = await Promise.all([proxy.listen(fence?.server), processesNow(), agents.prepare()]);

  let child: ChildProcess;
  try {
    const env = { ...buildProxyEnv(baseEnv, port, header.id, options.proxyLocalhost ?? false), ...(options.telemetryOff ? TELEMETRY_OFF : {}) };
    const [file = program, ...args] = fence?.around(options.command) ?? options.command;
    const launch = process.platform === "win32" ? windowsLaunch(options.command, baseEnv, options.cwd) : { file, args };
    child = await start(launch.file, launch.args, { stdio: options.stdio ?? "inherit", cwd: options.cwd, env, windowsVerbatimArguments: "verbatim" in launch });
  } catch (error) {
    // Nothing ran. An empty session would be the newest, and `earwig report` and `earwig lock` would act on it.
    await Promise.all([proxy.close(), fence?.finish()]);
    writer.discard();
    throw notStarted(program, error as NodeJS.ErrnoException);
  }
  childPid = child.pid;
  // The proxy only sees programs that use it. This looks for connections that went around it.
  watcher =
    !directScan
      ? undefined
      : new DirectWatcher({
          // With attach, the child only keeps the settings.
          rootPid: () => (joined ? undefined : childPid),
          rootLabel: header.command,
          proxyPort: () => port,
          emit,
          now,
          // Once loopback is to be proxied too, a loopback connection that skips the proxy is a bypass.
          includeLoopback: options.proxyLocalhost ?? false,
          attribution: options.attribution !== false,
          ...(netDir ? { netDir } : {}),
        });
  watcher?.start();
  agents.start();

  let running = true;
  const stopWaiting = new AbortController();
  const windows = process.platform === "win32";
  const forward = (signal: NodeJS.Signals) => async () => {
    // From here on the sessions are told to connect directly again, which is no way around earwig.
    if (joined) void watcher?.finish();
    if (!running) stopWaiting.abort();
    // A Windows console tells every program in it by itself, and sending a signal ends the program at once.
    else if (windows) return;
    // A terminal sends Ctrl-C and Ctrl-\ to the whole foreground job, so forwarding them would deliver them twice.
    else if (!FROM_KEYBOARD.includes(signal) || !((await inForeground()) ?? process.stdin.isTTY)) child.kill(signal);
  };
  const handlers = (windows ? (["SIGINT", "SIGBREAK", "SIGHUP"] as const) : (["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"] as const)).map((signal) => [signal, forward(signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    // It may have ended while start() was still returning.
    if (child.exitCode !== null || child.signalCode !== null) resolve({ code: child.exitCode, signal: child.signalCode });
  });
  running = false;
  const exitedAt = now();
  // With attach, the sessions go on, and were never the command's.
  const findLeft = async () => (options.attachedTo !== undefined ? [] : await leftBehind({ sessionId: header.id, before, members: watcher?.members ?? (childPid ? [{ pid: childPid }] : []) }));
  const [left] = await Promise.all([findLeft(), watcher?.finish(), agents.finish()]);
  // The command's last bytes may still be on their way, and what it left running has only this proxy.
  const drained = await proxy.drain({
    stop: stopWaiting.signal,
    // An open session cannot repeat a question that is cut off here, and there are pauses in an answer.
    ...(options.attachedTo === undefined ? {} : { idleMs: 5000 }),
    expecting: () => stillRunning(left).length > 0,
    onWaiting: () => warn(`${options.attachedTo === undefined ? `${program} has ended, but connections it left behind` : "connections of the sessions"} are still busy. Waiting for them; Ctrl-C ends them now.`),
  });
  if (drained === "limit") warn("connections left behind were still busy after a minute; ending them.");
  // Those that were left may have started others by now.
  const leftRunning = left.length ? stillRunning(await findLeft()).length : 0;
  await Promise.all([proxy.close(), fence?.finish()]);
  for (const [signal, handler] of handlers) process.off(signal, handler);
  writer.write({
    type: "end",
    t: exitedAt,
    exitCode: exit.code,
    ...(exit.signal ? { signal: exit.signal } : {}),
    ...(watcher ? { looks: watcher.looks, looksFailed: watcher.looksFailed, ...(watcher.earlier ? { earlier: watcher.earlier } : {}) } : {}),
    ...(fence?.incomplete ? { refusalsIncomplete: true } : {}),
    ...(leftRunning ? { leftRunning } : {}),
  });

  const signalNumber = exit.signal ? (osConstants.signals[exit.signal] ?? 0) : 0;
  const session = writer.session();
  const summary = summarize(session, policy.hasLock ? (host) => policy.isLocked(host) : undefined);
  if (writer.problem) warn(`the session log ${writer.file} is incomplete (${writer.problem}). The report for this run is complete; \`earwig report\` later will not be.`);
  writer.close();
  for (const { rule, hosts } of policy.missedSubdomains(summary.hosts.filter((h) => h.established > 0).map((h) => h.host))) {
    warn(`--block ${rule} covers that one name, not its subdomains: ${hosts.join(", ")} ${hosts.length === 1 ? "was" : "were"} let through. Add *.${rule} to cover them.`);
  }
  return { exitCode: exit.code ?? 128 + signalNumber, ...(exit.signal ? { signal: exit.signal } : {}), sessionFile: writer.file, session, summary };
}

/** Resolves once the command runs. */
function start(program: string, args: string[], options: { stdio: StdioOptions; cwd: string | undefined; env: NodeJS.ProcessEnv; windowsVerbatimArguments: boolean }): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, options);
    child.once("error", reject);
    child.once("spawn", () => {
      child.on("error", () => {}); // A signal that could not be delivered, for one, is not a reason to stop.
      resolve(child);
    });
  });
}
