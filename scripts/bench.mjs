// What earwig costs: `npm run bench`. No dependencies, no network: a server
// on this machine, a client that reaches it directly, and the same client
// wrapped by earwig. `--check` fails when a figure is over its budget, `--json`
// prints the figures, and `--against "<command>"` adds another CONNECT proxy
// to the comparison: a command that prints the port it listens on.
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(root, "dist", "src", "cli.js");
const SELF = fileURLToPath(import.meta.url);
const MiB = 1 << 20;
const windows = process.platform === "win32";
const flag = (name) => process.argv.includes(name);
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);

/** The sizes of one run. `--quick` is for a look, not for figures to quote. */
const SIZE = flag("--quick")
  ? { stream: 32 * MiB, parallel: 8, each: 4 * MiB, fresh: 60, kept: 500, starts: 5, idle: [6, 9] }
  : { stream: 256 * MiB, parallel: 16, each: 16 * MiB, fresh: 200, kept: 2000, starts: 15, idle: [6, 14] };

/**
 * What a figure may be at most (or at least, for throughput) before `--check`
 * fails. Two to four times what was measured, so that a slow machine in CI
 * passes and a change that makes earwig much slower does not. A new connection
 * waits for the system to say which process opened it, and how long that takes
 * differs by system.
 */
const BUDGET = {
  startMs: { most: { win32: 2000, other: 500 }, what: "earwig adds to the start of a command, in ms" },
  freshMs: { most: { win32: 200, darwin: 50, other: 40 }, what: "earwig adds to a new connection, in ms" },
  keptMs: { most: { other: 1 }, what: "earwig adds to one exchange on an open connection, in ms" },
  uploadMBs: { least: 100, what: "MB/s through earwig, upload" },
  downloadMBs: { least: 100, what: "MB/s through earwig, download" },
  rssMB: { most: { other: 500 }, what: "earwig's memory under load, in MB" },
  idlePercent: { most: { darwin: 40, other: 15 }, what: "share of one core that earwig and its tools use while the command waits, in %" },
};
const allowed = (most) => most?.[process.platform] ?? most?.other;

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;
const centile = (values, share) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))] ?? NaN;

// ---------------------------------------------------------------- the client

/** A socket whose data is taken as it comes, to be read by amount or up to a mark. */
class Reader {
  constructor(socket) {
    this.socket = socket;
    this.held = [];
    this.size = 0;
    this.ended = false;
    socket.on("data", (chunk) => {
      this.held.push(chunk);
      this.size += chunk.length;
      this.wake?.();
    });
    socket.on("close", () => {
      this.ended = true;
      this.wake?.();
    });
    socket.on("error", (error) => {
      this.failed = error;
      this.wake?.();
    });
  }

  async more() {
    if (this.failed) throw this.failed;
    if (this.ended) throw new Error("the connection ended early");
    await new Promise((resolve) => (this.wake = resolve));
    this.wake = undefined;
  }

  /** Reads and drops this many bytes. */
  async skip(bytes) {
    let left = bytes;
    for (;;) {
      left -= this.size;
      this.held = left < 0 ? [Buffer.concat(this.held).subarray(this.size + left)] : [];
      this.size = left < 0 ? -left : 0;
      if (left <= 0) return;
      await this.more();
    }
  }

  async upTo(mark) {
    for (;;) {
      const all = Buffer.concat(this.held);
      const at = all.indexOf(mark);
      if (at >= 0) {
        this.held = [all.subarray(at + mark.length)];
        this.size = this.held[0].length;
        return all.subarray(0, at).toString("latin1");
      }
      this.held = [all];
      await this.more();
    }
  }
}

function endpoint(text) {
  if (!text) return undefined;
  const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) };
}

/** A connection to the target, through the proxy when there is one. */
async function open(target, proxy) {
  const socket = net.connect(proxy ?? target);
  socket.setNoDelay(true);
  const reader = new Reader(socket);
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  if (proxy) {
    socket.write(`CONNECT ${target.host}:${target.port} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n\r\n`);
    const answer = await reader.upTo("\r\n\r\n");
    if (!/^HTTP\/1\.[01] 200/.test(answer)) throw new Error(`the proxy said: ${answer.split("\r\n")[0]}`);
  }
  return { socket, reader };
}

const CHUNK = Buffer.alloc(64 << 10, 97);

/** Sends this many bytes over an open connection and waits until the server has them all. */
async function upload({ socket, reader }, bytes) {
  socket.write(`U ${bytes}\n`);
  for (let left = bytes; left > 0; left -= CHUNK.length) {
    const piece = left >= CHUNK.length ? CHUNK : CHUNK.subarray(0, left);
    if (!socket.write(piece)) await new Promise((resolve) => socket.once("drain", resolve));
  }
  await reader.upTo("ok\n");
  socket.destroy();
}

async function download({ socket, reader }, bytes) {
  socket.write(`D ${bytes}\n`);
  await reader.skip(bytes);
  socket.destroy();
}

const PING = Buffer.alloc(64, 98);

/** What the wrapped command does: every kind of traffic once, timed. Prints one line of JSON. */
async function client() {
  const target = endpoint(process.env.BENCH_TARGET);
  const proxy = endpoint(process.env.BENCH_PROXY ?? process.env.HTTPS_PROXY ?? process.env.https_proxy);
  const size = JSON.parse(process.env.BENCH_SIZE);
  const timed = async (work) => {
    const from = performance.now();
    await work();
    return performance.now() - from;
  };
  const mbs = (bytes, ms) => bytes / 1e6 / (ms / 1000);

  // New connections, one after the other: connect, ask, get the answer, close.
  const fresh = [];
  for (let i = 0; i < size.fresh + 10; i++) {
    const ms = await timed(async () => {
      const { socket, reader } = await open(target, proxy);
      socket.write(Buffer.concat([Buffer.from("E\n"), PING]));
      await reader.skip(PING.length);
      socket.destroy();
    });
    if (i >= 10) fresh.push(ms);
  }

  // One connection that stays open, as an agent's stream to its model does.
  const kept = [];
  const { socket, reader } = await open(target, proxy);
  socket.write("E\n");
  for (let i = 0; i < size.kept + 50; i++) {
    const ms = await timed(async () => {
      socket.write(PING);
      await reader.skip(PING.length);
    });
    if (i >= 50) kept.push(ms);
  }
  socket.destroy();

  // The connections are opened first: how long that takes is the figure above, not part of these.
  const one = await open(target, proxy);
  const up = await timed(() => upload(one, size.stream));
  const other = await open(target, proxy);
  const down = await timed(() => download(other, size.stream));
  const all = await Promise.all(Array.from({ length: size.parallel }, () => open(target, proxy)));
  const many = await timed(() => Promise.all(all.map((each) => upload(each, size.each))));
  console.log(
    JSON.stringify({
      proxied: Boolean(proxy),
      freshMs: median(fresh),
      freshP95Ms: centile(fresh, 0.95),
      keptMs: median(kept),
      keptP95Ms: centile(kept, 0.95),
      uploadMBs: mbs(size.stream, up),
      downloadMBs: mbs(size.stream, down),
      parallelMBs: mbs(size.parallel * size.each, many),
    }),
  );
}

// ---------------------------------------------------------------- the server

/** Takes `U <bytes>` (reads them, says ok), `D <bytes>` (sends them) and `E` (sends back whatever comes). */
function startServer() {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    socket.on("error", () => {});
    let head = Buffer.alloc(0);
    const first = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf(10);
      if (end < 0) return;
      socket.off("data", first);
      const [mode, count] = head.subarray(0, end).toString().split(" ");
      const rest = head.subarray(end + 1);
      if (mode === "E") {
        if (rest.length) socket.write(rest);
        socket.on("data", (data) => socket.write(data));
      } else if (mode === "U") {
        let left = Number(count) - rest.length;
        if (left <= 0) return void socket.end("ok\n");
        socket.on("data", (data) => (left -= data.length) <= 0 && socket.end("ok\n"));
      } else {
        let left = Number(count);
        const send = () => {
          while (left > 0) {
            const piece = left >= CHUNK.length ? CHUNK : CHUNK.subarray(0, left);
            left -= piece.length;
            if (!socket.write(piece)) return void socket.once("drain", send);
          }
          socket.end();
        };
        send();
      }
    };
    socket.on("data", first);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ------------------------------------------------------------- the measuring

/** A process's memory in MB and the processor time it has used in seconds, or undefined where that cannot be read. */
function usage(pid) {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const peak = /^VmHWM:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      return Promise.resolve({ rssMB: Number(peak?.[1]) / 1024, cpuS: (Number(fields[11]) + Number(fields[12])) / 100 });
    } catch {
      return Promise.resolve(undefined);
    }
  }
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile("ps", ["-o", "rss=,time=", "-p", String(pid)], (error, out) => {
      const match = /^\s*(\d+)\s+(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(out ?? "");
      if (error || !match) return resolve(undefined);
      resolve({ rssMB: Number(match[1]) / 1024, cpuS: Number(match[2] ?? 0) * 3600 + Number(match[3]) * 60 + Number(match[4]) });
    });
  });
}

/** Looks at a process five times a second until `stop()`, and keeps the most it saw. */
function watch(pid) {
  const most = { rssMB: 0, cpuS: 0 };
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    const now = await usage(pid);
    busy = false;
    if (!now) return;
    most.rssMB = Math.max(most.rssMB, now.rssMB);
    most.cpuS = Math.max(most.cpuS, now.cpuS);
  }, 200);
  return () => (clearInterval(timer), most.rssMB ? most : undefined);
}

const cleanEnv = (more = {}) => {
  const env = { ...process.env, ...more };
  for (const name of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(name) && !(name in more)) delete env[name];
  return env;
};

/** Runs a command to its end and returns what it printed. */
function run(file, args, env, onStart) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.once("error", reject);
    child.once("close", (status) => (status === 0 ? resolve(out) : reject(new Error(`${file} ended with status ${status}`))));
    onStart?.(child);
  });
}

/** The traffic of `client()`, directly or wrapped by earwig with these options, with what earwig used meanwhile. */
async function traffic(target, home, earwigArgs) {
  const env = cleanEnv({ BENCH_TARGET: target, BENCH_SIZE: JSON.stringify(SIZE), EARWIG_HOME: home, NODE_NO_WARNINGS: "1" });
  if (!earwigArgs) return JSON.parse(await run(process.execPath, [SELF, "--client"], env));
  let stop;
  const out = await run(process.execPath, [CLI, "--quiet", "--proxy-localhost", ...earwigArgs, "--", process.execPath, SELF, "--client"], env, (child) => (stop = watch(child.pid)));
  return { ...JSON.parse(out), ...stop() };
}

/** The same through another proxy: a command that prints the port it listens on. */
async function trafficThrough(target, command) {
  const relay = spawn(command, { shell: true, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve, reject) => {
      relay.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
      relay.once("exit", () => reject(new Error(`${command} ended before it printed a port`)));
    });
    // With a shell in between, the pid is the shell's. On Linux and macOS a shell runs a single command in its own place, so it is the proxy's all the same.
    const stop = watch(relay.pid);
    const env = cleanEnv({ BENCH_TARGET: target, BENCH_SIZE: JSON.stringify(SIZE), BENCH_PROXY: `127.0.0.1:${port}` });
    return { ...JSON.parse(await run(process.execPath, [SELF, "--client"], env)), ...stop() };
  } finally {
    relay.kill();
  }
}

/** How long a command takes from start to end, as the median of several runs, in ms. */
function startTime(file, args, env) {
  const times = [];
  for (let i = 0; i < SIZE.starts + 1; i++) {
    const from = performance.now();
    const { status, error } = spawnSync(file, args, { env, stdio: "ignore" });
    if (status !== 0) throw error ?? new Error(`${file} ${args.join(" ")} ended with status ${status}`);
    if (i > 0) times.push(performance.now() - from); // The first run fills the caches of the system.
  }
  return median(times);
}

/** Processor time, in seconds, of earwig and the tools it starts around a command that waits this long, and earwig's memory near the end. */
async function waitingRun(home, earwigArgs, seconds) {
  // `times` is the shell's own account of what its children used, the tools of earwig included.
  const script = `"$0" "$1" --quiet ${earwigArgs.join(" ")} -- sleep ${seconds} & pid=$!; sleep ${seconds - 1}; ps -o rss= -p $pid; wait $pid; times`;
  const lines = (await run("sh", ["-c", script, process.execPath, CLI], cleanEnv({ EARWIG_HOME: home }))).trim().split("\n");
  const used = [...(lines.at(-1) ?? "").matchAll(/(\d+)m([\d.]+)s/g)].reduce((sum, [, minutes, rest]) => sum + Number(minutes) * 60 + Number(rest), 0);
  return { used, rssMB: Number(lines[0]) / 1024 };
}

/**
 * What earwig uses while the command it wraps does nothing, as a share of one
 * core. earwig looks for direct connections more often in the first five
 * seconds, so two runs of different length are compared: what the longer one
 * used on top is the cost of the time after.
 */
async function waitingCost(home, earwigArgs) {
  if (windows) return undefined;
  const [short, long] = SIZE.idle;
  const [first, whole] = await Promise.all([waitingRun(home, earwigArgs, short), waitingRun(home, earwigArgs, long)]);
  return { firstPercent: (first.used / short) * 100, percent: (Math.max(0, whole.used - first.used) / (long - short)) * 100, rssMB: whole.rssMB };
}

async function main() {
  const home = mkdtempSync(join(tmpdir(), "earwig-bench-"));
  const server = await startServer();
  const target = `127.0.0.1:${server.address().port}`;
  const env = cleanEnv({ EARWIG_HOME: home, NODE_NO_WARNINGS: "1" });
  const quick = windows ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "exit"]] : ["true", []];
  try {
    const start = {
      commandMs: startTime(quick[0], quick[1], env),
      nodeMs: startTime(process.execPath, ["-e", "0"], env),
      earwigMs: startTime(process.execPath, [CLI, "--quiet", "--", quick[0], ...quick[1]], env),
      earwigBareMs: startTime(process.execPath, [CLI, "--quiet", "--no-attribution", "--no-direct-scan", "--", quick[0], ...quick[1]], env),
    };
    const direct = await traffic(target, home);
    const earwig = await traffic(target, home, []);
    const bare = await traffic(target, home, ["--no-attribution", "--no-direct-scan"]);
    const against = option("--against") ? await trafficThrough(target, option("--against")) : undefined;
    const [waiting, waitingBare] = await Promise.all([waitingCost(home, []), waitingCost(home, ["--no-direct-scan"])]);
    const result = { platform: process.platform, node: process.version, start, direct, earwig, bare, ...(against ? { against } : {}), ...(waiting ? { waiting, waitingBare } : {}) };

    const added = {
      startMs: start.earwigMs - start.commandMs,
      freshMs: earwig.freshMs - direct.freshMs,
      keptMs: earwig.keptMs - direct.keptMs,
      uploadMBs: earwig.uploadMBs,
      downloadMBs: earwig.downloadMBs,
      rssMB: earwig.rssMB,
      idlePercent: waiting?.percent,
    };
    const over = Object.entries(BUDGET).filter(([name, { most, least }]) => added[name] !== undefined && (most ? added[name] > allowed(most) : added[name] < least));

    if (flag("--json")) console.log(JSON.stringify({ ...result, added }, null, 2));
    else {
      const n = (value, digits = 0) => (value === undefined || Number.isNaN(value) ? "-" : value.toFixed(digits));
      const row = (label, r) => `  ${label.padEnd(34)}${n(r.freshMs, 2).padStart(9)}${n(r.keptMs, 3).padStart(9)}${n(r.uploadMBs).padStart(9)}${n(r.downloadMBs).padStart(9)}${n(r.parallelMBs).padStart(9)}${n(r.rssMB).padStart(8)}${n(r.cpuS, 1).padStart(8)}`;
      console.log(`\nearwig bench · ${process.platform} · Node ${process.version}\n`);
      console.log(`  Start to end of a command that does nothing, median of ${SIZE.starts}:`);
      console.log(`    the command alone ${n(start.commandMs)} ms · Node.js alone ${n(start.nodeMs)} ms · earwig ${n(start.earwigMs)} ms · earwig without looking at processes ${n(start.earwigBareMs)} ms\n`);
      console.log(`  ${"".padEnd(34)}${"new".padStart(9)}${"kept".padStart(9)}${"up".padStart(9)}${"down".padStart(9)}${`${SIZE.parallel} up`.padStart(9)}${"memory".padStart(8)}${"cpu".padStart(8)}`);
      console.log(`  ${"".padEnd(34)}${"ms".padStart(9)}${"ms".padStart(9)}${"MB/s".padStart(9)}${"MB/s".padStart(9)}${"MB/s".padStart(9)}${"MB".padStart(8)}${"s".padStart(8)}`);
      console.log(row("directly", direct));
      console.log(row("through earwig", earwig));
      console.log(row("  without looking at processes", bare));
      if (against) console.log(row(`through ${option("--against").split(/[\\/ ]/).at(-1)}`, against));
      if (waiting) {
        console.log(`\n  While the command waits, earwig and its tools use ${n(waiting.percent, 1)}% of one core and ${n(waiting.rssMB)} MB of memory,`);
        console.log(`  ${n(waiting.firstPercent, 1)}% in the first ${SIZE.idle[0]} seconds. Without the search for direct connections: ${n(waitingBare.percent, 1)}%, and ${n(waitingBare.firstPercent, 1)}% at first.`);
      }
      console.log(`\n  new: a connection that asks one thing. kept: one exchange on an open connection. Both are medians.\n`);
    }
    if (flag("--check")) {
      for (const [name, { what, most, least }] of over) console.log(`OVER BUDGET  ${what}: ${added[name].toFixed(2)}, allowed ${most ? `at most ${allowed(most)}` : `at least ${least}`}`);
      if (over.length) process.exitCode = 1;
      else console.log("ok    every figure is within its budget");
    }
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

await (flag("--client") ? client() : main());
