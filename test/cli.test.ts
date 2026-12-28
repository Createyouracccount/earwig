import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadBundledOptOuts } from "../src/catalog.js";
import { listSessionIds, resolveSessionFile } from "../src/store.js";
import { buildProxyEnv, noProxyMatches, upstreamsFromEnv } from "../src/run.js";
import { closedPort, startHttpOrigin, tempDir, unixOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const hasCurl = spawnSync("curl", ["--version"]).status === 0;

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function earwig(args: string[], options: { home: string; cwd?: string; env?: NodeJS.ProcessEnv } = { home: tempDir() }): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, EARWIG_HOME: options.home, NO_COLOR: "1", ...options.env };
    // The test machine may itself sit behind a proxy; these runs must not chain through it.
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) if (!options.env?.[name]) delete env[name];
    const child = spawn(process.execPath, [CLI, ...args], { cwd: options.cwd ?? options.home, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("buildProxyEnv sets every spelling, keeps loopback direct and sends every other excluded host through earwig", () => {
  const env = buildProxyEnv({ NO_PROXY: "corp.internal", PATH: "/bin" }, 4321, "sid", false);
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) assert.equal(env[name], "http://127.0.0.1:4321");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1", "a host the list covers would go round --block and --frozen unseen");
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.doesNotMatch(env.NO_PROXY ?? "", /\[/, "Python's httpx, and the Anthropic SDK with it, refuses to start when the list has a bracket in it");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.equal(env.EARWIG_SESSION, "sid");
  assert.equal(env.PATH, "/bin");
  assert.equal(buildProxyEnv({ NO_PROXY: "localhost,corp.internal" }, 1, "s", true).NO_PROXY, "127.0.0.1:1", "only earwig itself is reached directly");
  assert.equal(buildProxyEnv({ NO_PROXY: "*" }, 1, "s", false).NO_PROXY, "localhost,127.0.0.1,::1");
});

test("upstreamsFromEnv keeps HTTPS and HTTP parents apart and chains only through http:// proxies", () => {
  assert.deepEqual(upstreamsFromEnv({}), { upstream: {}, ignored: [] });
  const both = upstreamsFromEnv({ HTTPS_PROXY: "http://secure.corp:3128", http_proxy: "http://plain.corp:8080" }).upstream;
  assert.equal(both.tunnel?.host, "secure.corp:3128");
  assert.equal(both.http?.host, "plain.corp:8080");
  const onlyHttps = upstreamsFromEnv({ HTTPS_PROXY: "http://secure.corp:3128" }).upstream;
  assert.equal(onlyHttps.http, undefined, "plaintext HTTP must not be sent to a proxy that was only set for HTTPS");
  const all = upstreamsFromEnv({ ALL_PROXY: "http://all.corp:3128", NO_PROXY: "internal.corp" }).upstream;
  assert.equal(all.tunnel?.host, "all.corp:3128");
  assert.equal(all.http?.host, "all.corp:3128");
  assert.equal(all.bypass?.("db.internal.corp", 443), true);
  assert.equal(all.bypass?.("example.com", 443), false);
  // curl, git and Python take a value without a scheme as http.
  assert.equal(upstreamsFromEnv({ HTTPS_PROXY: "proxy.corp:8080" }).upstream.tunnel?.href, "http://proxy.corp:8080/");
  assert.equal(upstreamsFromEnv({ HTTP_PROXY: "user:pw@10.0.0.1:8080" }).upstream.http?.host, "10.0.0.1:8080");
  assert.deepEqual(upstreamsFromEnv({ ALL_PROXY: "socks5://127.0.0.1:1080" }), { upstream: {}, ignored: ["socks5://127.0.0.1:1080"] });
});

test("noProxyMatches understands exact names, domain suffixes, ports and the catch-all", () => {
  assert.equal(noProxyMatches("localhost,corp.internal", "corp.internal"), true);
  assert.equal(noProxyMatches("corp.internal", "db.corp.internal"), true);
  assert.equal(noProxyMatches(".corp.internal, *.other.test", "a.other.test"), true);
  assert.equal(noProxyMatches("corp.internal:8443", "corp.internal", 8443), true);
  assert.equal(noProxyMatches("corp.internal:8443", "corp.internal", 443), false, "an entry with a port covers that port only");
  assert.equal(noProxyMatches("corp.internal", "corp.internal", 443), true);
  assert.equal(noProxyMatches("::1", "::1", 80), true, "a bare IPv6 literal is not a name with a port");
  assert.equal(noProxyMatches("[::1]:8080", "::1", 8080), true);
  assert.equal(noProxyMatches("[::1]:8080", "::1", 80), false);
  assert.equal(noProxyMatches("[fe80::1]", "fe80::1", 443), true);
  assert.equal(noProxyMatches("corp.internal", "notcorp.internal"), false);
  assert.equal(noProxyMatches("", "example.com"), false);
  assert.equal(noProxyMatches("*", "example.com"), true);
});

test("--help, --version and usage errors", async () => {
  const help = await earwig(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /see every host your coding agent talks to/);
  const version = await earwig(["--version"]);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);
  const unknown = await earwig(["--nope", "true"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown option --nope/);
  const missing = await earwig(["--block", "telemetry"]);
  assert.equal(missing.code, 2);
});

test("the wrapped command's exit code and arguments pass through untouched", async () => {
  const result = await earwig(["--quiet", "--", process.execPath, "-e", "process.exit(process.argv.includes('--frozen') ? 7 : 1)", "--", "--frozen"]);
  assert.equal(result.code, 7, result.stderr);
  const missing = await earwig(["definitely-not-a-real-command-earwig"]);
  assert.equal(missing.code, 127, "what a shell, env and timeout give");
  assert.match(missing.stderr, /command not found/);
});

test("NO_PROXY entries and hosts are compared in one spelling", () => {
  assert.equal(noProxyMatches("[0:0:0:0:0:0:0:1]", "::1", 443), true);
  assert.equal(noProxyMatches("::1", "0:0:0:0:0:0:0:1"), true);
  assert.equal(noProxyMatches("Example.COM.", "api.example.com"), true);
  assert.equal(noProxyMatches("[::ffff:127.0.0.1]:8080", "127.0.0.1", 8080), true);
  assert.equal(noProxyMatches("[::ffff:127.0.0.1]:8080", "127.0.0.1", 9090), false);
  assert.equal(noProxyMatches("0.0.1", "10.0.0.1"), false, "part of an IP address is not a domain suffix");
});

test("a connection that goes around the proxy is reported, and --fail-on-direct turns it into a failure", async () => {
  const origin = await startHttpOrigin("direct");
  const home = tempDir();
  // Ignores the proxy variables on purpose and holds the connection long enough to be seen.
  const script = `const s=require("net").connect(${origin.port},"127.0.0.1");s.on("error",()=>{});setTimeout(()=>process.exit(0),1500)`;
  // The run that has to find it goes on until it has: on a slow machine a fixed time is over before that.
  const untilFound = script.replace("setTimeout(()=>process.exit(0),1500)", `const fs=require("fs"),dir=process.env.EARWIG_HOME+"/sessions/";setInterval(()=>{if(fs.readdirSync(dir).some((name)=>fs.readFileSync(dir+name,"utf8").includes('"type":"direct"')))process.exit(0)},100);setTimeout(()=>process.exit(0),15000)`);
  try {
    const run = await earwig(["--proxy-localhost", "--fail-on-direct", "--", process.execPath, "-e", untilFound], { home });
    assert.equal(run.code, 3, run.stderr);
    assert.match(run.stderr, /WENT AROUND EARWIG/);
    assert.match(run.stderr, new RegExp(`127\\.0\\.0\\.1:${origin.port}\\s+node`));
    const report = await earwig(["report", "--json"], { home });
    const summary = JSON.parse(report.stdout) as { direct: Array<{ remote: string; port: number }>; totals: { direct: number; conns: number } };
    assert.deepEqual(summary.direct.map((d) => [d.remote, d.port]), [["127.0.0.1", origin.port]]);
    assert.equal(summary.totals.conns, 0, "nothing went through the proxy");

    // Without --proxy-localhost, loopback traffic is not earwig's business and is not reported.
    const quiet = await earwig(["--fail-on-direct", "--", process.execPath, "-e", script], { home });
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /WENT AROUND/);
    // The scan can be switched off, but not together with the option that depends on it.
    const both = await earwig(["--proxy-localhost", "--no-direct-scan", "--fail-on-direct", "--", process.execPath, "-e", script], { home });
    assert.equal(both.code, 2, both.stderr);
    const off = await earwig(["--proxy-localhost", "--no-direct-scan", "--", process.execPath, "-e", script], { home });
    assert.doesNotMatch(off.stderr, /WENT AROUND/);
    assert.match(off.stderr, /not looked for in this session/);
  } finally {
    await origin.close();
  }
});

test("a wrapped program sees the proxy variables", async () => {
  const result = await earwig(["--quiet", "--", process.execPath, "-e", "console.log(process.env.HTTPS_PROXY, process.env.NODE_USE_ENV_PROXY, process.env.EARWIG_SESSION)"]);
  assert.match(result.stdout, /^http:\/\/127\.0\.0\.1:\d+ 1 \d{8}-\d{6}-\d{3}-[0-9a-f]{4}\n$/);
});

test("end to end: run, report, lock, frozen and fail-on-new", { skip: !hasCurl }, async () => {
  const home = tempDir();
  const project = tempDir();
  // The first answer waits until curl has been named in the log. On a busy
  // machine that can take longer than earwig holds a request for it, and a
  // curl that has already finished can no longer be found.
  const named = async () => {
    const dir = join(home, "sessions");
    for (let i = 0; i < 400; i++) {
      if (existsSync(dir) && readdirSync(dir).some((name) => readFileSync(join(dir, name), "utf8").includes('"label":"curl"'))) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const origin = await startHttpOrigin("payload", named);
  const url = `http://127.0.0.1:${origin.port}/`;
  try {
    // 1. A plain run records the host and prints the table on stderr.
    const run = await earwig(["--proxy-localhost", "--", "curl", "-s", url], { home, cwd: project });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, "payload", "the wrapped command's stdout is left alone");
    assert.match(run.stderr, /earwig · curl · 1 host/);
    assert.match(run.stderr, /127\.0\.0\.1 \[plaintext\]/);
    assert.equal(readdirSync(join(home, "sessions")).length, 1);

    // 2. The session file never stores the command's arguments.
    const sessionText = readFileSync(join(home, "sessions", readdirSync(join(home, "sessions"))[0] as string), "utf8");
    assert.doesNotMatch(sessionText, new RegExp(String(origin.port) + "/"), "arguments must not be written to the session log");
    assert.equal(sessionText.includes(project), false, "the working directory must not be written to the session log");

    // 3. report --json reads the same session back.
    const report = await earwig(["report", "--json"], { home, cwd: project });
    const summary = JSON.parse(report.stdout) as { hosts: Array<{ host: string; procs: Record<string, number> }>; totals: { conns: number } };
    assert.equal(summary.hosts[0]?.host, "127.0.0.1");
    assert.equal(summary.totals.conns, 1);
    assert.deepEqual(summary.hosts[0]?.procs, { curl: 1 });

    // 4. --frozen without a lockfile is refused with an explanation.
    const noLock = await earwig(["--frozen", "--", "curl", "-s", url], { home, cwd: project });
    assert.equal(noLock.code, 1);
    assert.match(noLock.stderr, /--frozen needs a lockfile/);
    const noLockFail = await earwig(["--fail-on-new", "--", "curl", "-s", url], { home, cwd: project });
    assert.equal(noLockFail.code, 1, "--fail-on-new cannot pass silently when there is nothing to compare against");
    assert.match(noLockFail.stderr, /--fail-on-new needs a lockfile/);

    // 5. lock --dry-run changes nothing; lock writes the file; a second lock is a no-op.
    const dry = await earwig(["lock", "--dry-run"], { home, cwd: project });
    assert.match(dry.stdout, /\+ 127\.0\.0\.1/);
    assert.equal(existsSync(join(project, "earwig.lock")), false);
    const lock = await earwig(["lock"], { home, cwd: project });
    assert.match(lock.stdout, /created .*earwig\.lock \(1 host\)/);
    assert.deepEqual(JSON.parse(readFileSync(join(project, "earwig.lock"), "utf8")), { version: 1, hosts: { "127.0.0.1": "unknown" } });
    assert.match((await earwig(["lock"], { home, cwd: project })).stdout, /already covers every host/);

    // 6. With the host locked, --frozen lets it through.
    const frozenOk = await earwig(["--proxy-localhost", "--frozen", "--", "curl", "-s", url], { home, cwd: project });
    assert.equal(frozenOk.stdout, "payload");

    // 7. A host outside the lock is refused in frozen mode and never reaches the origin.
    const before = origin.requests.length;
    const frozenBlocked = await earwig(["--proxy-localhost", "--frozen", "--", "curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", `http://localhost:${origin.port}/`], { home, cwd: project });
    assert.equal(frozenBlocked.stdout, "403");
    assert.match(frozenBlocked.stderr, /localhost \[blocked/);
    assert.equal(origin.requests.length, before);

    // 8. --fail-on-new lets the traffic through but fails the run.
    const failOnNew = await earwig(["--proxy-localhost", "--fail-on-new", "--", "curl", "-s", `http://localhost:${origin.port}/`], { home, cwd: project });
    assert.equal(failOnNew.stdout, "payload");
    assert.equal(failOnNew.code, 3);
    assert.match(failOnNew.stderr, /1 host is not in earwig\.lock/);

    // 9. --block refuses by host pattern.
    const blocked = await earwig(["--proxy-localhost", "--block", "127.0.0.1", "--", "curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", url], { home, cwd: project });
    assert.equal(blocked.stdout, "403");

    // 10. The HTML report is written and names the host.
    const htmlFile = join(project, "report.html");
    await earwig(["report", "--html", htmlFile], { home, cwd: project });
    assert.match(readFileSync(htmlFile, "utf8"), /earwig report: curl/);

    // 11. sessions lists every run.
    const sessions = await earwig(["sessions"], { home, cwd: project });
    assert.equal(sessions.stdout.trim().split("\n").length, readdirSync(join(home, "sessions")).length);
  } finally {
    await origin.close();
  }
});

test("after --, a name that begins with a dash is a name with subcommands too", async () => {
  const home = tempDir();
  mkdirSync(join(home, "-project"));
  const { code, stdout } = await earwig(["detach", "--", "-project"], { home });
  assert.equal(code, 0);
  assert.match(stdout, /not attached to .*-project\n/);
  assert.match((await earwig(["detach", "-project"], { home })).stderr, /unknown option -project/);
});

test("--optout telemetry sets the switches for the command and says where they do nothing", async () => {
  const home = tempDir();
  const print = ["--", process.execPath, "-p", "[process.env.DISABLE_TELEMETRY, process.env.DO_NOT_TRACK].join()"];
  const env = { DISABLE_TELEMETRY: undefined, DO_NOT_TRACK: "0" };
  assert.equal((await earwig(["-q", ...print], { home, env })).stdout.trim(), ",0", "nothing is set unasked");
  const off = await earwig(["-q", "--optout", "telemetry", ...print], { home, env });
  assert.equal(off.stdout.trim(), "1,1");
  assert.doesNotMatch(off.stderr, /earwig/, "Node.js 22 has a warning of its own there");
  assert.deepEqual((JSON.parse((await earwig(["report", "--json"], { home })).stdout) as { optedOut?: string[] }).optedOut, ["telemetry"]);
  const other = await earwig(["--optout=updates", ...print], { home });
  assert.equal(other.code, 2);
  assert.match(other.stderr, /--optout updates: telemetry is the only thing/);
});

unixOnly("--optout telemetry says what it takes along in Claude Code, and that Codex does not go by it", async () => {
  const home = tempDir();
  for (const name of ["claude", "codex", "gh"]) writeFileSync(join(home, name), "#!/bin/sh\n", { mode: 0o755 });
  const said = async (name: string) => (await earwig(["-q", "--optout", "telemetry", "--", join(home, name)], { home })).stderr;
  assert.match(await said("claude"), /also leaves out some features, such as \/ship/);
  assert.match(await said("codex"), /OpenAI Codex CLI is not known to go by either. `earwig optouts codex` lists its own switch/);
  assert.equal(await said("gh"), "");
});

test("optouts lists documented switches and filters by tool", async () => {
  const all = await earwig(["optouts"]);
  assert.match(all.stdout, /Claude Code/);
  assert.match(all.stdout, /DISABLE_TELEMETRY/);
  assert.match(all.stdout, /DISABLE_TELEMETRY=1 .*some features are unavailable/, "a switch is listed with what it takes away");
  const codex = await earwig(["optouts", "codex"]);
  assert.match(codex.stdout, /Codex/);
  assert.doesNotMatch(codex.stdout, /DISABLE_TELEMETRY/);
  const pages = loadBundledOptOuts().flatMap((row) => [row.source, ...(row.moreSources ?? [])]);
  assert.deepEqual(all.stdout.match(/(?<=^ {4})https:\S+$/gm), pages, "every page that a row relies on is shown");
  assert.match((await earwig(["optouts", "no-such-tool"])).stdout, /no documented switches on file/);
});

test("explain reports catalog rows with their source and admits what it does not know", async () => {
  const known = await earwig(["explain", "http-intake.logs.us5.datadoghq.com"]);
  assert.match(known.stdout, /category\s+Telemetry/);
  assert.match(known.stdout, /source\s+https:\/\//);
  const unknown = await earwig(["explain", "nobody-knows.example"]);
  assert.match(unknown.stdout, /not in the catalog/);
});

test("a session with no traffic locks to an empty lockfile, which then refuses everything", { skip: !hasCurl }, async () => {
  const origin = await startHttpOrigin("payload");
  const home = tempDir();
  const project = tempDir();
  const url = `http://127.0.0.1:${origin.port}/`;
  try {
    await earwig(["--quiet", "--", process.execPath, "-e", ""], { home, cwd: project });
    const lock = await earwig(["lock"], { home, cwd: project });
    assert.match(lock.stdout, /created .*earwig\.lock \(0 hosts\)/);
    assert.deepEqual(JSON.parse(readFileSync(join(project, "earwig.lock"), "utf8")), { version: 1, hosts: {} });

    const failOnNew = await earwig(["--proxy-localhost", "--fail-on-new", "--", "curl", "-s", url], { home, cwd: project });
    assert.equal(failOnNew.code, 3, "an empty lockfile is still a lockfile");
    const frozen = await earwig(["--proxy-localhost", "--frozen", "--", "curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", url], { home, cwd: project });
    assert.equal(frozen.stdout, "403");
  } finally {
    await origin.close();
  }
});

test("a host that never answered is reported as unreachable and is not locked in", { skip: !hasCurl }, async () => {
  const home = tempDir();
  const project = tempDir();
  const port = await closedPort();
  const run = await earwig(["--proxy-localhost", "--", "curl", "-s", "-o", "/dev/null", `http://127.0.0.1:${port}/`], { home, cwd: project });
  assert.match(run.stderr, /127\.0\.0\.1 \[unreachable, plaintext\]/);
  assert.match(run.stderr, /1 connection never reached the host/);
  const report = await earwig(["report", "--json"], { home, cwd: project });
  const summary = JSON.parse(report.stdout) as { hosts: Array<{ failed: number; established: number; up: number }> };
  assert.deepEqual([summary.hosts[0]?.failed, summary.hosts[0]?.established, summary.hosts[0]?.up], [1, 0, 0]);
  const lock = await earwig(["lock"], { home, cwd: project });
  assert.doesNotMatch(lock.stdout, /\+ 127\.0\.0\.1/);
  assert.deepEqual(JSON.parse(readFileSync(join(project, "earwig.lock"), "utf8")), { version: 1, hosts: {} });
});

test("--proxy-localhost removes every spelling of a loopback exclusion, and NO_PROXY is compared in canonical spelling", () => {
  const base = { NO_PROXY: "localhost:3000, LOCALHOST ,127.0.0.1,[::1]:8080,::1,127.0.0.53,app.localhost,internal.corp,.example.com" };
  assert.equal(buildProxyEnv(base, 9000, "s", true).NO_PROXY, "127.0.0.1:9000");
  // Without the flag, every spelling of loopback stays, and nothing else does.
  const kept = buildProxyEnv(base, 9000, "s", false).NO_PROXY ?? "";
  assert.deepEqual(kept.split(","), ["localhost:3000", "LOCALHOST", "127.0.0.1", "[::1]:8080", "::1", "127.0.0.53", "app.localhost", "localhost"]);
  // A capital sigma in an exclusion names the same host as it does in a rule.
  assert.equal(noProxyMatches("foo.ΟΣ", "foo.xn--0xai", 443), true);
  assert.equal(noProxyMatches("foo.ΟΣ", "foo.xn--0xag", 443), false);
  assert.equal(noProxyMatches("LOCALHOST:3000", "localhost", 3000), true);
  assert.equal(noProxyMatches("LOCALHOST:3000", "localhost", 3001), false);
});

test("NO_PROXY address ranges: only loopback ones are passed on, and all are honoured for the parent proxy", () => {
  const base = { NO_PROXY: "127.0.0.0/8,localhost,::1/128,127.0.0.1/32,10.0.0.0/8,fd00::/8,internal.corp" };
  assert.equal(buildProxyEnv(base, 9000, "s", true).NO_PROXY, "127.0.0.1:9000");
  assert.equal(buildProxyEnv(base, 9000, "s", false).NO_PROXY, "127.0.0.0/8,localhost,::1/128,127.0.0.1/32,127.0.0.1,::1");
  // An IPv4-mapped range is the same range written the long way.
  assert.equal(buildProxyEnv({ NO_PROXY: "::ffff:127.0.0.0/104,::ffff:10.0.0.0/104" }, 9000, "s", false).NO_PROXY, "::ffff:127.0.0.0/104,localhost,127.0.0.1,::1");
  assert.equal(noProxyMatches("::ffff:10.0.0.0/104", "10.20.30.40", 443), true);
  assert.equal(noProxyMatches("::ffff:10.0.0.0/104", "11.0.0.1", 443), false);
  // A range that covers more than loopback would take other hosts round earwig.
  assert.equal(buildProxyEnv({ NO_PROXY: "0.0.0.0/0,126.0.0.0/7" }, 9000, "s", false).NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(noProxyMatches("10.0.0.0/8", "10.20.30.40", 443), true);
  assert.equal(noProxyMatches("10.0.0.0/8", "11.0.0.1", 443), false);
  assert.equal(noProxyMatches("fd00::/8", "fd12:3456::1", 443), true);
  assert.equal(noProxyMatches("fd00::/8", "2001:db8::1", 443), false);
  assert.equal(noProxyMatches("10.0.0.0/8", "ten.example.com", 443), false, "a range covers addresses, not names");
  assert.equal(noProxyMatches("10.0.0.0/99", "10.0.0.1", 443), false, "an impossible prefix covers nothing");
});

test("the newest session is the one that started last, whatever its id says", () => {
  const home = tempDir();
  const dir = join(home, "sessions");
  mkdirSync(dir, { recursive: true });
  const header = (id: string, startedAt: string) => JSON.stringify({ type: "session", v: 1, id, startedAt, command: "agent", earwig: "0.1.0", platform: "test" }) + "\n";
  // Clocks went back between these two: the later session has the earlier-looking id.
  writeFileSync(join(dir, "20261101-015900-000-aaaa.jsonl"), header("20261101-015900-000-aaaa", "2026-11-01T05:59:00.000Z"));
  writeFileSync(join(dir, "20261101-010100-000-bbbb.jsonl"), header("20261101-010100-000-bbbb", "2026-11-01T06:01:00.000Z"));
  writeFileSync(join(dir, "20261030-120000-000-cccc.jsonl"), "not json\n");
  // Unreadable files go first, by id, wherever their names would fall among the others.
  writeFileSync(join(dir, "20261101-013000-000-dddd.jsonl"), "");
  assert.deepEqual(listSessionIds(dir), ["20261030-120000-000-cccc", "20261101-013000-000-dddd", "20261101-015900-000-aaaa", "20261101-010100-000-bbbb"]);
  assert.match(resolveSessionFile(undefined, dir), /20261101-010100-000-bbbb\.jsonl$/);
});

/** Writes a finished session with one reached host per name. */
function writeSession(home: string, id: string, startedAt: string, command: string, hosts: string[], finished = true): void {
  const dir = join(home, "sessions");
  mkdirSync(dir, { recursive: true });
  const lines = [JSON.stringify({ type: "session", v: 1, id, startedAt, command, earwig: "0.1.0", platform: "test" })];
  hosts.forEach((host, index) => {
    lines.push(JSON.stringify({ type: "open", id: index, t: index, host, port: 443, scheme: "tunnel", action: "allow", category: "unknown", dialed: true }));
    lines.push(JSON.stringify({ type: "close", id: index, t: index + 1, up: 100, down: 100 }));
  });
  if (finished) lines.push(JSON.stringify({ type: "end", t: 50, exitCode: 0 }));
  writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n") + "\n");
}

test("earwig diff compares the newest session with the one before it of the same command", async () => {
  const home = tempDir();
  writeSession(home, "20261224-090000-000-aaaa", "2026-12-24T09:00:00.000Z", "agent", ["api.test", "old.test"]);
  writeSession(home, "20261224-093000-000-bbbb", "2026-12-24T09:30:00.000Z", "other", ["elsewhere.test"]);
  writeSession(home, "20261224-100000-000-cccc", "2026-12-24T10:00:00.000Z", "agent", ["api.test", "new.test"]);

  const text = await earwig(["diff"], { home });
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /before {2}20261224-090000-000-aaaa/);
  assert.match(text.stdout, /after {3}20261224-100000-000-cccc/);
  assert.match(text.stdout, /\+ new\.test/);
  assert.match(text.stdout, /- old\.test/);
  assert.doesNotMatch(text.stdout, /elsewhere\.test/);

  const json = await earwig(["diff", "--json", "bbbb", "cccc"], { home });
  const diff = JSON.parse(json.stdout) as { before: { command: string }; added: Array<{ host: string }>; removed: Array<{ host: string }> };
  assert.equal(diff.before.command, "other");
  assert.deepEqual(diff.added.map((d) => d.host).sort(), ["api.test", "new.test"]);
  assert.deepEqual(diff.removed.map((d) => d.host), ["elsewhere.test"]);

  const one = await earwig(["diff", "bbbb"], { home });
  assert.match(one.stdout, /earwig diff · other → agent/);

  const self = await earwig(["diff", "cccc"], { home });
  assert.equal(self.code, 1);
  assert.match(self.stderr, /is the newest session/);
  const three = await earwig(["diff", "aaaa", "bbbb", "cccc"], { home });
  assert.equal(three.code, 2);
});

test("earwig diff explains itself when there is nothing earlier to compare with", async () => {
  const home = tempDir();
  writeSession(home, "20261224-090000-000-aaaa", "2026-12-24T09:00:00.000Z", "other", ["a.test"]);
  writeSession(home, "20261224-100000-000-cccc", "2026-12-24T10:00:00.000Z", "agent", ["a.test"]);
  const result = await earwig(["diff"], { home });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /no earlier finished session of `agent` to compare with/);
});

test("earwig diff takes its baseline from a finished session and flags an unfinished one", async () => {
  const home = tempDir();
  writeSession(home, "20261224-090000-000-aaaa", "2026-12-24T09:00:00.000Z", "agent", ["api.test", "old.test"]);
  writeSession(home, "20261224-093000-000-bbbb", "2026-12-24T09:30:00.000Z", "agent", ["api.test"], false);
  writeSession(home, "20261224-100000-000-cccc", "2026-12-24T10:00:00.000Z", "agent", ["api.test", "new.test"], false);
  const result = await earwig(["diff"], { home });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /before {2}20261224-090000-000-aaaa/, "the cut-short session in between is skipped");
  assert.match(result.stdout, /The later session has no end/);
  const named = await earwig(["diff", "bbbb", "cccc"], { home });
  assert.match(named.stdout, /The earlier session has no end/);
  assert.match(named.stdout, /The later session has no end/);
});

test("earwig sessions says when older sessions are left out, and --all lists them", async () => {
  const home = tempDir();
  for (let i = 0; i < 32; i++) {
    const minute = String(i).padStart(2, "0");
    writeSession(home, `20261224-09${minute}00-000-${minute}aa`, `2026-12-24T09:${minute}:00.000Z`, "agent", ["a.test"]);
  }
  const brief = await earwig(["sessions"], { home });
  assert.match(brief.stdout, /^\(2 older sessions not shown; `earwig sessions --all` lists every one\)\n/);
  assert.equal(brief.stdout.trim().split("\n").length, 31);
  const all = await earwig(["sessions", "--all"], { home });
  assert.equal(all.stdout.trim().split("\n").length, 32);
  assert.doesNotMatch(all.stdout, /not shown/);
  assert.equal((await earwig(["sessions", "--everything"], { home })).code, 2);
});
