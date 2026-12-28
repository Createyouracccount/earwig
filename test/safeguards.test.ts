// What must hold when something is wrong: a mistyped rule, a damaged file, a
// full disk, a missing tool. Each of these once passed without a word.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Policy, ruleProblem } from "../src/policy.js";
import { directScanNote, renderReport } from "../src/report.js";
import { SessionWriter, parseSession, readSession } from "../src/store.js";
import { summarize } from "../src/summary.js";
import { diffSessions } from "../src/diff.js";
import type { OpenEvent } from "../src/types.js";
import { macOnly, startHttpOrigin, tempDir, unixOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const node = (script: string, ...args: string[]) => ["--", process.execPath, "-e", script, ...args];
/** Node 22 prints a warning of its own when it is told to use a proxy. Set only where a test reads the whole of stderr: it would hide earwig's warnings too. */
const QUIET_NODE = { NODE_NO_WARNINGS: "1" };
/** Asks the proxy for a tunnel to each host and prints the status, whether or not NO_PROXY covers it. */
const TUNNELS = `
const http = require("node:http"), proxy = new URL(process.env.HTTPS_PROXY);
(async () => { for (const host of process.argv.slice(1)) await new Promise((next) => {
  const done = (res, socket) => { console.log(host, res.statusCode); socket?.destroy(); next(); };
  http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: host + ":443" }).on("connect", done).on("response", done).on("error", next).end();
}); })();`;

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], options: { home?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Result> {
  const home = options.home ?? tempDir();
  const env: NodeJS.ProcessEnv = { ...process.env, EARWIG_HOME: home, NO_COLOR: "1" };
  for (const name of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(name)) delete env[name];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: home, env: { ...env, ...options.env } });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk: Buffer) => (out.stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (out.stderr += chunk));
    child.once("close", (code) => resolve({ code, ...out }));
  });
}

/** Stands in for the user's own proxy and opens every tunnel itself, so that no test needs a name to resolve. */
async function parentProxy(): Promise<{ env: NodeJS.ProcessEnv; close: () => void }> {
  const server = http.createServer().on("connect", (_req, socket) => {
    socket.on("error", () => {});
    socket.on("end", () => socket.end()).resume();
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { env: { HTTPS_PROXY: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, close: () => server.close() };
}

test("a rule that could never match is refused, with the rule that was probably meant", async () => {
  for (const good of ["telemetry", "Telemetry", "Error reporting", "MODEL-API", "localhost", "*", "*.example.com", "api.*.example.com", "bücher.de", "::1", "[::1]", "127.0.0.1", "intranet.", "a_b.test"]) {
    assert.equal(ruleProblem(good), undefined, good);
  }
  for (const [bad, hint] of [
    ["telemetri", /did you mean telemetry\?/],
    ["intranet", /no such category.*write intranet\. with a dot/],
    // Too short to resemble anything: a wrong guess would block other traffic.
    ["npm", /no such category; categories are model-api, /],
    ["none", /no such category; categories are /],
    ["telemetry updates", /separate rules with commas/],
    ["https://api.example.com/v1", /write api\.example\.com$/],
    ["api.example.com:443", /covers every port: write api\.example\.com$/],
    ["[::1]:80", /write ::1$/],
    [".example.com", /write \*\.example\.com$/],
    ["10.0.0.0/8", /address ranges are not supported/],
    ["https://*.example.com", /not a host pattern/],
    ["a..b", /not a host name/],
  ] as const) {
    assert.match(ruleProblem(bad) ?? "(accepted)", hint, bad);
  }
  for (const flag of ["--block", "--allow"]) {
    const refused = await run([flag, "telemetri", ...node("console.log('ran')")]);
    assert.deepEqual([refused.code, refused.stdout], [2, ""]);
    assert.match(refused.stderr, new RegExp(`${flag} telemetri: `));
  }
  assert.equal((await run(["--block=", ...node("")])).code, 2, "an empty rule blocks nothing either");
  const policy = new Policy({ block: ["Telemetry"] });
  assert.equal(policy.decide("x.test", "telemetry").action, "block");
  assert.equal(new Policy({ block: ["*"], allow: ["a.test"] }).decide("2001:db8::1", "unknown").action, "block");
});

test("--block for one name says so when its subdomains were let through", async () => {
  const parent = await parentProxy();
  const result = await run(["-q", "--block", "vendor.test", ...node(TUNNELS, "vendor.test", "api.vendor.test")], { env: parent.env });
  parent.close();
  assert.equal(result.stdout, "vendor.test 403\napi.vendor.test 200\n");
  assert.match(result.stderr, /covers that one name.*api\.vendor\.test was let through\. Add \*\.vendor\.test/);
  const chosen = new Policy({ block: ["vendor.test"], allow: ["api.vendor.test"] });
  assert.deepEqual(chosen.missedSubdomains(["api.vendor.test", "cdn.vendor.test"]), [{ rule: "vendor.test", hosts: ["cdn.vendor.test"] }], "a host allowed by name was not missed");
});

test("the caller's NO_PROXY cannot take a host round --block and --frozen", async () => {
  const result = await run(["-q", ...node("console.log(process.env.NO_PROXY, process.env.no_proxy)")], { env: { NO_PROXY: ".corp.test,127.0.0.1:9", no_proxy: ".corp.test" } });
  assert.equal(result.stdout, "127.0.0.1:9,localhost,127.0.0.1,::1 127.0.0.1:9,localhost,127.0.0.1,::1\n");
});

test("--frozen leaves this machine's own addresses alone unless they are proxied on purpose", async () => {
  const frozen = new Policy({ frozen: true, lockedHosts: [], loopbackExempt: true });
  for (const host of ["localhost", "app.localhost", "127.0.0.1", "::1", "0.0.0.0"]) assert.equal(frozen.decide(host, "unknown").action, "allow", host);
  assert.equal(frozen.decide("10.0.0.1", "unknown").action, "block");
  assert.equal(new Policy({ frozen: true, lockedHosts: [], loopbackExempt: true, block: ["::1"] }).decide("::1", "unknown").action, "block", "an explicit rule still wins");
  // A client that sends http://[::1] to the proxy on its own must not fail because of a rule for everything else.
  for (const rule of ["*", "unknown"]) {
    assert.equal(new Policy({ block: [rule], loopbackExempt: true }).decide("::1", "unknown").action, "allow", rule);
    assert.equal(new Policy({ block: [rule] }).decide("::1", "unknown").action, "block", rule);
    assert.equal(new Policy({ block: [rule], loopbackExempt: true }).decide("example.com", "unknown").action, "block", rule);
  }
  assert.equal(new Policy({ frozen: true, lockedHosts: [] }).decide("::1", "unknown").action, "block");
});

test("a run whose hosts are locked or blocked on purpose passes --fail-on-new", async () => {
  const parent = await parentProxy();
  const home = tempDir();
  const command = ["-q", "--block", "ads.test", "--fail-on-new", ...node(TUNNELS, "api.test", "ads.test")];
  writeFileSync(join(home, "earwig.lock"), JSON.stringify({ version: 1, hosts: {} }));
  const first = await run(command, { home, env: parent.env });
  assert.equal(first.code, 3);
  assert.match(first.stderr, /--fail-on-new: not in .*earwig\.lock: api\.test\n/, "even a quiet run says why it failed, and names only what is new");
  await run(["lock"], { home });
  assert.equal((await run(command, { home, env: parent.env })).code, 0);
  parent.close();
});

test("a damaged lockfile is named, and stops only what depends on it", async () => {
  const home = tempDir();
  writeFileSync(join(home, "earwig.lock"), "<<<<<<< HEAD\n{}\n");
  const plain = await run(["-q", ...node("console.log('ran')")], { home });
  assert.deepEqual([plain.code, plain.stdout], [0, "ran\n"]);
  for (const args of [["--frozen"], ["--fail-on-new"], ["--lockfile", "earwig.lock"]]) {
    const strict = await run(["-q", ...args, ...node("console.log('ran')")], { home });
    assert.deepEqual([strict.code, strict.stdout], [1, ""], args.join(" "));
    assert.match(strict.stderr, /cannot read the lockfile .*earwig\.lock: .*merge conflict/);
  }
  assert.match(plain.stderr, /earwig\.lock/);
  assert.equal((await run(["report"], { home })).code, 0);
  assert.equal((await run(["lock"], { home })).code, 1);
});

test("losing the session log stops neither the command nor the report", async () => {
  const origin = await startHttpOrigin("ok");
  const home = tempDir();
  // Removing the folder is what a test can do; a full disk is covered below.
  const script = `
const http = require("node:http"), fs = require("node:fs"), proxy = new URL(process.env.HTTP_PROXY);
const get = () => new Promise((done) => http.get({ host: proxy.hostname, port: proxy.port, path: "http://127.0.0.1:${origin.port}/", agent: false }, (res) => res.resume().on("end", () => done(res.statusCode))).on("error", (e) => done(e.code)));
(async () => { const a = await get(); fs.rmSync(${JSON.stringify(join(home, "sessions"))}, { recursive: true }); console.log(a, await get()); process.exit(7); })();`;
  const file = join(home, "report.json");
  const result = await run(["--proxy-localhost", `--json=${file}`, ...node(script)], { home });
  await origin.close();
  assert.deepEqual([result.code, result.stdout], [7, "200 200\n"]);
  assert.match(result.stderr, /the session log .* is incomplete/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).totals.conns, 2);
});

test("events that could not be written are kept for the report, and a torn line does not spoil the next one", async () => {
  const dir = tempDir();
  const writer = new SessionWriter({ type: "session", v: 1, id: "s", startedAt: "2026-12-25T00:00:00.000Z", command: "x", earwig: "0", platform: "test" }, dir);
  const open = (id: number): OpenEvent => ({ type: "open", id, t: id, host: `h${id}.test`, port: 443, scheme: "tunnel", action: "allow", category: "unknown" });
  writer.write(open(1));
  // Swapping the descriptor for a read-only one makes writes fail, as a full disk does.
  const inner = writer as unknown as { fd: number };
  const good = inner.fd;
  inner.fd = -1;
  writer.write(open(2));
  inner.fd = good;
  // Part of that line did reach the disk.
  appendFileSync(writer.file, JSON.stringify(open(2)).slice(0, 30));
  writer.write(open(3));
  assert.deepEqual(readSession(writer.file).opens.map((o) => o.host), ["h1.test", "h3.test"], "the file on disk has every line that could be written");
  assert.deepEqual(writer.session().opens.map((o) => o.host), ["h1.test", "h2.test", "h3.test"]);
  assert.ok(writer.problem);
  writer.close();
  if (process.platform !== "win32") assert.deepEqual([statSync(writer.file).mode & 0o777], [0o600], "a log of every host contacted is private");
  if (process.platform !== "win32") {
    const home = tempDir();
    await run(["-q", ...node("")], { home });
    assert.equal(statSync(join(home, "sessions")).mode & 0o777, 0o700, "nobody else can list the sessions either");
  }
});

unixOnly("a home that cannot be written to is an error that says what to do", async () => {
  const home = tempDir();
  writeFileSync(join(home, "file"), "");
  const result = await run(["-q", ...node("console.log('ran')")], { env: { EARWIG_HOME: join(home, "file") } });
  assert.deepEqual([result.code, result.stdout], [1, ""]);
  assert.match(result.stderr, /cannot write a session log in .*Set EARWIG_HOME/);
});

test("a command that never started gives the shell's status and leaves no session behind", async () => {
  const home = tempDir();
  await run(["-q", ...node("")], { home });
  assert.equal((await run(["no-such-command-earwig"], { home })).code, 127);
  const plain = join(home, "plain.txt");
  writeFileSync(plain, "text\n", { mode: 0o644 });
  if (process.platform !== "win32") assert.equal((await run([plain], { home })).code, 126);
  assert.equal(readdirSync(join(home, "sessions")).length, 1, "`earwig report` and `earwig lock` still act on the last real session");
});

test("--fail-on-direct fails when the check could not be made, and finds its tools on a short PATH", async () => {
  const server = net.createServer((socket) => socket.on("error", () => {}).resume());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // Ends once earwig has reported a connection, or a look has failed: on a slow machine a fixed time is over before that.
  const afterLooks = `const fs = require("node:fs"), dir = process.env.EARWIG_HOME + "/sessions/", start = Date.now();
    setInterval(() => { const seen = fs.readdirSync(dir).some((name) => fs.readFileSync(dir + name, "utf8").includes('"type":"direct"')); if (seen || Date.now() - start > Number(process.env.AT_MOST ?? 15000)) process.exit(0); }, 100)`;
  // Opened after the first look, so it takes a second one to find it.
  const script = `setTimeout(() => require("node:net").connect(${(server.address() as AddressInfo).port}, "127.0.0.1"), 700); ${afterLooks}`;
  const args = ["-q", "--proxy-localhost", "--fail-on-direct", ...node(script)];
  const cron = await run(args, { env: { PATH: "/usr/bin:/bin" } });
  assert.equal(cron.code, 3);
  assert.match(cron.stderr, /connections went around earwig: 127\.0\.0\.1:\d+/);
  if (process.platform === "darwin") {
    const bin = tempDir();
    // netstat is asked first, and lsof when that is of no use.
    for (const tool of ["netstat", "lsof"]) writeFileSync(join(bin, tool), "#!/bin/sh\necho no >&2\nexit 1\n", { mode: 0o755 });
    const blind = await run(args, { env: { PATH: `${bin}:/usr/bin:/bin`, AT_MOST: "2600" } });
    assert.equal(blind.code, 3);
    assert.match(blind.stderr, /could not look/);
    // Only the first look works: what it saw counts, and the gap is mentioned.
    // The command goes on until a look has failed: on a slow machine a fixed time holds only one.
    writeFileSync(join(bin, "netstat"), `#!/bin/sh\n[ -e "${bin}/used" ] && { echo no >&2; touch "${bin}/failed"; exit 1; }\ntouch "${bin}/used"\nexec /usr/sbin/netstat "$@"\n`);
    const untilFailed = `const end = Date.now() + 15000; setInterval(() => { if (Date.now() > end || require("node:fs").existsSync(${JSON.stringify(join(bin, "failed"))})) setTimeout(() => process.exit(0), 300); }, 50)`;
    const partly = await run(["-q", "--proxy-localhost", "--fail-on-direct", ...node(untilFailed)], { env: { PATH: `${bin}:/usr/bin:/bin` } });
    assert.equal(partly.code, 0);
    assert.match(partly.stderr, /--fail-on-direct: \d+ of \d+ looks for direct connections failed, so one may have been missed/);
  }
  server.close();
});

macOnly("on macOS a command that is over at once does not get past --fail-on-direct", async () => {
  const server = net.createServer((socket) => socket.on("error", () => {}).resume());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const script = `const s = require("node:net").connect(${(server.address() as AddressInfo).port}, "127.0.0.1", () => s.end()); s.resume()`;
  const { code, stderr } = await run(["-q", "--proxy-localhost", "--fail-on-direct", ...node(script)]);
  assert.equal(code, 3);
  assert.match(stderr, /connections went around earwig: 127\.0\.0\.1:\d+/);
  server.close();
});

test("sessions says which ones have no end, and an unclear session name is refused", async () => {
  const home = tempDir();
  mkdirSync(join(home, "sessions"));
  const session = (id: string, pid: number, end: boolean) =>
    writeFileSync(join(home, "sessions", `${id}.jsonl`), [{ type: "session", v: 1, id, startedAt: "2026-12-25T00:00:00.000Z", command: "x", earwig: "0", platform: "test", pid }, ...(end ? [{ type: "end", t: 5, exitCode: 0 }] : [])].map((e) => JSON.stringify(e) + "\n").join(""));
  session("s-over", process.pid, true);
  session("s-running", process.pid, false);
  session("s-killed", 2 ** 22 + 1, false);
  const { stdout } = await run(["sessions"], { home });
  const line = (id: string) => stdout.split("\n").find((text) => text.includes(id)) ?? "";
  assert.match(line("s-running"), /still running/);
  assert.match(line("s-killed"), /cut short/);
  assert.doesNotMatch(line("s-over"), /still running|cut short/);
  assert.match((await run(["lock", "--dry-run", "s-killed"], { home })).stderr, /has no end/);
  assert.doesNotMatch((await run(["lock", "--dry-run", "s-over"], { home })).stderr, /has no end/);
  const unclear = await run(["report", "s-"], { home });
  assert.equal(unclear.code, 1);
  assert.match(unclear.stderr, /matches 3 sessions/);
});

test("options that would do nothing are refused, and every subcommand answers --help", async () => {
  const home = tempDir();
  const ran = join(home, "ran");
  const touch = node(`require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`);
  for (const args of [["--dry-run", ...touch], ["--quiet=yes", ...touch], ["--frozen=true", ...touch], ["--json=", ...touch]]) {
    assert.equal((await run(args, { home })).code, 2, args[0]);
    assert.equal(existsSync(ran), false, `${args[0]} ran the command`);
  }
  for (const args of [["report", "--frozen"], ["report", "a", "b"], ["diff", "--html", "x"], ["explain", "a.test", "b.test"], ["watch", "now"]]) assert.equal((await run(args, { home })).code, 2, args.join(" "));
  const helps = await Promise.all(["report", "diff", "lock", "sessions", "explain", "optouts", "watch", "run"].map((name) => run([name, "--help"], { home })));
  for (const help of helps) assert.match(help.stdout, /^earwig - see every host/);
});

test("--json=<file> and --html <file> leave the command's own streams alone", async () => {
  const home = tempDir();
  const result = await run(["-q", `--json=${join(home, "r.json")}`, "--html", join(home, "r.html"), ...node("console.error('progress'); process.exit(4)")], { home });
  assert.deepEqual(result, { code: 4, stdout: "", stderr: "progress\n" });
  const report = JSON.parse(readFileSync(join(home, "r.json"), "utf8"));
  assert.deepEqual([report.format, report.exitCode], [1, 4]);
  assert.match(readFileSync(join(home, "r.html"), "utf8"), /^<!doctype html>/);
  const lost = await run(["-q", "--html", join(home, "no", "r.html"), ...node("")], { home });
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, /could not write the report/);
});

test("explain takes what other commands print, and a closed pipe is not an error", async () => {
  for (const text of ["api.anthropic.com", "api.anthropic.com:443", "https://user@api.anthropic.com/v1?x=1", "API.Anthropic.com."]) {
    const { stdout } = await run(["explain", text]);
    assert.match(stdout, /^api\.anthropic\.com\n[\s\S]*also +Telemetry, Feature flags\n[\s\S]*source +https:/, text);
  }
  assert.doesNotMatch((await run(["explain", "api.anthropic.com"])).stdout, /matched/);
  assert.match((await run(["explain", "x1.ingest.us.sentry.io"])).stdout, /^x1\.ingest\.us\.sentry\.io\n[\s\S]*matched +\*/, "says which row a host was found under");
  const child = spawn(process.execPath, [CLI, "optouts"], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.destroy();
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
  await new Promise((resolve) => child.once("close", resolve));
  assert.equal(stderr, "");
});

/** A finished session's summary, from the events a test cares about. */
const summaryOf = (events: object[], end: object = {}) =>
  summarize(parseSession([{ type: "session", v: 1, id: "s", startedAt: "2026-12-25T00:00:00.000Z", command: "x", earwig: "0", platform: "test", directScan: true }, ...events, { type: "end", t: 9, exitCode: 0, ...end }].map((event) => JSON.stringify(event)).join("\n")));

test("a report says when nobody looked for direct connections, or not every time", () => {
  assert.equal(directScanNote(summaryOf([], { looks: 4, looksFailed: 0 })), undefined);
  assert.match(directScanNote(summaryOf([], { looks: 0, looksFailed: 0 })) ?? "", /did not get to look/);
  assert.match(directScanNote(summaryOf([], { looks: 0, looksFailed: 2 })) ?? "", /tried to look .* and could not/);
  assert.match(directScanNote(summaryOf([], { looks: 1, looksFailed: 3 })) ?? "", /^3 of 4 looks .* failed/);
  const looked = summaryOf([], { looks: 1, looksFailed: 3 });
  assert.equal(diffSessions(looked, summaryOf([], { looks: 0, looksFailed: 0 })).direct.compared, false);
  assert.equal(diffSessions(looked, looked).direct.compared, true);
});

test("a report uses late process names, says what was left running, and warns of plaintext only where it leaves the machine", () => {
  const plain = (host: string) => [
    { type: "open", id: 1, t: 1, host, port: 80, scheme: "http", action: "allow", category: "unknown" },
    { type: "proc", id: 1, proc: { pid: 5, label: "late-name", chain: ["late-name"] } },
    { type: "close", id: 1, t: 2, up: 5, down: 5 },
  ];
  const away = renderReport(summaryOf(plain("a.test"), { leftRunning: 2 }));
  assert.match(away, /a\.test .*late-name/);
  assert.match(away, /anyone on the network path/);
  assert.match(away, /2 processes that the command started were still running/);
  assert.match(renderReport(summaryOf([], { leftRunning: 1 })), /1 process that the command started was still running/);
  assert.doesNotMatch(renderReport(summaryOf(plain("127.0.0.1"))), /anyone on the network path|still running/);
});

unixOnly("JSON on stderr stands alone: reasons and warnings are inside it", async () => {
  const parent = await parentProxy();
  const home = tempDir();
  writeFileSync(join(home, "earwig.lock"), JSON.stringify({ version: 1, hosts: {} }));
  const args = ["--fail-on-new", "--block", "vendor.test"];
  const result = await run([...args, "--json", ...node(TUNNELS, "api.vendor.test")], { env: { ...parent.env, ...QUIET_NODE }, home });
  assert.equal(result.code, 3);
  const report = JSON.parse(result.stderr);
  assert.match(report.failures.join(), /--fail-on-new: not in .*api\.vendor\.test/);
  assert.match(report.warnings.join(), /api\.vendor\.test was let through/);
  const file = join(home, "r.json");
  const beside = await run(["-q", ...args, `--json=${file}`, ...node(TUNNELS, "api.vendor.test")], { env: parent.env, home });
  assert.match(beside.stderr, /let through[^]*--fail-on-new/, "with a file, people still read it on stderr");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).failures.length, 1);
  parent.close();
});

test("slips on the command line are named: a missing lockfile, a missing file name, options in the wrong place", async () => {
  const home = tempDir();
  await run(["-q", ...node("")], { home });
  for (const [args, code, message] of [
    [["--lockfile", "wrong.lock", ...node("console.log('ran')")], 1, /wrong\.lock does not exist/],
    [["report", "--lockfile", "wrong.lock"], 1, /wrong\.lock does not exist/],
    [["--html", ...node("console.log('ran')")], 2, /--html needs a value/],
    [["--block", ...node("console.log('ran')")], 2, /--block needs a value/],
    [["-q", "report"], 127, /command not found: report\. .*earwig report/],
    [["--json", "out.json", ...node("console.log('ran')")], 127, /use --json=out\.json/],
    [["report", "--json", "out.json"], 1, /no session matches "out\.json"\. .*use --json=out\.json/],
  ] as const) {
    const result = await run([...args], { home });
    assert.deepEqual([result.code, result.stdout], [code, ""], args.join(" "));
    assert.match(result.stderr, message);
  }
  assert.deepEqual(readdirSync(home).sort(), ["sessions"], "no file named after an option appeared");
});

unixOnly("a helper started just before the command ended is waited for, and one that stays is reported", async () => {
  const origin = await startHttpOrigin("ok");
  const ask = `require("node:http").get({ host: "127.0.0.1", port: new URL(process.env.HTTP_PROXY).port, path: "http://127.0.0.1:${origin.port}/", agent: false }, (res) => res.resume());`;
  const helper = (script: string) => node(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" }).unref()`);
  const flushed = await run(["-q", "--proxy-localhost", ...helper(ask)], { env: QUIET_NODE });
  await origin.close();
  assert.deepEqual([origin.requests.length, flushed.stderr], [1, ""]);
  const started = Date.now();
  const stays = await run(["--proxy-localhost", ...helper("setTimeout(() => {}, 4000)")]);
  assert.ok(Date.now() - started < 3900, "it is not waited for until it ends");
  assert.match(stays.stderr, /1 process that the command started was still running at the end/);
});

unixOnly("Ctrl-C reaches the command once, and ends the wait for what it left behind", async () => {
  const home = tempDir();
  const start = (args: string[]) => {
    // A session of its own: no terminal delivers the signal to the command as well.
    const child = spawn(process.execPath, [CLI, "-q", "--proxy-localhost", ...args], { env: { ...process.env, EARWIG_HOME: home }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (text += chunk));
    const said = async (what: string) => {
      for (let i = 0; i < 500 && !text.includes(what); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(text.includes(what), `${what} was not said in: ${text}`);
    };
    return { child, said, closed: new Promise<number | null>((resolve) => child.once("exit", resolve)), text: () => text };
  };
  const counting = start(node(`let n = 0; process.on("SIGINT", () => n++); console.log("ready"); setTimeout(() => console.log("got", n), 800)`));
  await counting.said("ready");
  counting.child.kill("SIGINT");
  await counting.closed;
  await counting.said("got 1");

  const server = net.createServer((socket) => void socket.on("error", () => {}).resume());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // Never quiet for long, so only Ctrl-C or the one-minute limit ends the wait.
  const chatty = `const s = require("node:net").connect(new URL(process.env.HTTPS_PROXY).port, "127.0.0.1", () => { s.write("CONNECT 127.0.0.1:${(server.address() as AddressInfo).port} HTTP/1.1\\r\\n\\r\\n"); setInterval(() => s.write("x"), 50); }); s.on("error", () => process.exit()).on("close", () => process.exit()); setTimeout(() => process.exit(), 20000);`;
  const waiting = start(node(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(chatty)}], { stdio: "ignore" }).unref(); setTimeout(() => process.exit(5), 300)`));
  await waiting.said("Waiting for them");
  const asked = Date.now();
  waiting.child.kill("SIGINT");
  assert.equal(await waiting.closed, 5);
  assert.ok(Date.now() - asked < 3000);
  server.close();
});

unixOnly("data written just before the command ended still arrives, and a background process can finish", async () => {
  let received = 0;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
      socket.pause();
      setTimeout(() => socket.resume(), 2);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const home = tempDir();
  const size = 12_000_000;
  const upload = `
const proxy = new URL(process.env.HTTPS_PROXY), socket = require("node:net").connect(proxy.port, proxy.hostname, () => socket.write("CONNECT 127.0.0.1:${port} HTTP/1.1\\r\\n\\r\\n"));
socket.once("data", () => socket.end(Buffer.alloc(${size}), () => process.exit(0)));`;
  const child = await run(["-q", "--proxy-localhost", ...node(upload)], { home });
  // What earwig has handed to the system is still being read by the server.
  const arrived = async () => {
    for (let i = 0; i < 300 && received < size; i++) await new Promise((r) => setTimeout(r, 10));
    return received;
  };
  assert.equal(child.code, 0);
  assert.equal(await arrived(), size);
  const later = join(home, "later");
  const background = `setTimeout(() => { ${upload.replace("process.exit(0)", `{ require("node:fs").writeFileSync(${JSON.stringify(later)}, "sent"); process.exit(0); }`)} }, 50)`;
  received = 0;
  writeFileSync(join(home, "bg.cjs"), background);
  await run(["-q", "--proxy-localhost", "--", "sh", "-c", `"${process.execPath}" "${join(home, "bg.cjs")}" >/dev/null 2>&1 & "${process.execPath}" -e "setTimeout(() => {}, 400)"`], { home });
  assert.equal(await arrived(), size, "the background upload went on after the wrapped command had ended");
  assert.equal(readFileSync(later, "utf8"), "sent");
  server.close();
  rmSync(later, { force: true });
});
