// What scripts, CI jobs and hooks rely on. Every option goes in through argv,
// and only what a caller can see is checked: statuses, streams, files.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startHttpOrigin, tempDir, unixOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

/** Opens a tunnel to each host in turn and prints the status it got, such as `a.test 403`. */
const CLIENT = `
const http = require("node:http"), proxy = new URL(process.env.HTTPS_PROXY);
(async () => {
  for (const host of process.argv.slice(1)) await new Promise((next) => {
    const done = (res, socket) => { console.log(host, res.statusCode); socket?.destroy(); next(); };
    http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: host + ":443" })
      .on("connect", done).on("response", done).on("error", next).end();
  });
  process.exitCode = Number(process.env.THEN_EXIT ?? 0);
})();`;

/** The user's own proxy. It opens every tunnel itself, so no test needs a name to resolve. */
async function parentProxy(): Promise<{ env: NodeJS.ProcessEnv; asked: string[]; close: () => void }> {
  const asked: string[] = [];
  const server = http.createServer().on("connect", (req, socket) => {
    asked.push(String(req.url));
    socket.on("error", () => {});
    socket.on("end", () => socket.end()).resume();
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { env: { HTTPS_PROXY: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, asked, close: () => server.close() };
}

function start(args: string[], options: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const home = options.home ?? tempDir();
  const env: NodeJS.ProcessEnv = { ...process.env, EARWIG_HOME: home, NO_COLOR: "1" };
  for (const name of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(name)) delete env[name];
  const child = spawn(process.execPath, [CLI, ...args], { cwd: home, env: { ...env, ...options.env } });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (out.stdout += chunk));
  child.stderr.on("data", (chunk: Buffer) => (out.stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.once("close", (code) => resolve({ code, ...out })));
  return { child, done, out };
}
const run = (...args: Parameters<typeof start>) => start(...args).done;
const node = (script: string, ...args: string[]) => ["--", process.execPath, "-e", script, ...args];

test("--block and --allow, in every documented spelling, decide what is let out", async () => {
  const parent = await parentProxy();
  const result = await run(["-q", "--block=a.test,b.test", "--block", "c.test", "--allow", "b.test", ...node(CLIENT, "a.test", "b.test", "c.test", "d.test")], { env: parent.env });
  parent.close();
  assert.equal(result.stdout, "a.test 403\nb.test 200\nc.test 403\nd.test 200\n");
  assert.deepEqual(parent.asked, ["b.test:443", "d.test:443"], "what is let out goes through the user's own proxy");
});

test("--lockfile names the file that --frozen, --fail-on-new and the report go by", async () => {
  const parent = await parentProxy();
  const home = tempDir();
  const lockfile = join(home, "other.lock");
  writeFileSync(lockfile, JSON.stringify({ version: 1, hosts: { "a.test": "unknown" } }));
  const client = node(CLIENT, "a.test", "b.test");
  const frozen = await run(["-q", "--lockfile", lockfile, "--frozen", ...client], { home, env: parent.env });
  assert.equal(frozen.stdout, "a.test 200\nb.test 403\n");
  assert.equal((await run(["-q", `--lockfile=${lockfile}`, "--fail-on-new", ...client], { home, env: parent.env })).code, 3);
  assert.equal((await run(["-q", "--lockfile", lockfile, "--fail-on-new", ...client], { home, env: { ...parent.env, THEN_EXIT: "7" } })).code, 7, "the command's own failure wins");
  parent.close();
  const report = JSON.parse((await run(["report", "--json", "--lockfile", lockfile], { home })).stdout);
  assert.deepEqual(report.hosts.map((h: { host: string; locked: boolean }) => [h.host, h.locked]).sort(), [["a.test", true], ["b.test", false]]);
});

test("the command's stdout stays its own; --json and --quiet decide what earwig adds to stderr", async () => {
  const command = node('console.log("out"); process.exit(5)');
  const json = await run(["--json", ...command]);
  assert.deepEqual([json.code, json.stdout], [5, "out\n"]);
  assert.equal(JSON.parse(json.stderr.slice(json.stderr.indexOf("{\n"))).exitCode, 5, "the record keeps the exit status too");
  assert.deepEqual(await run(["-q", ...command]), { code: 5, stdout: "out\n", stderr: "" });
});

unixOnly("signals: earwig ends the way the command did, and SIGTERM to earwig reaches the command", async () => {
  const killed = (signal: string) => new Promise((resolve) => start([...node(`process.kill(process.pid, "${signal}"); setTimeout(() => {}, 5000)`)]).child.once("exit", (code, by) => resolve([code, by])));
  assert.deepEqual(await Promise.all(["SIGTERM", "SIGINT", "SIGHUP"].map(killed)), [[null, "SIGTERM"], [null, "SIGINT"], [null, "SIGHUP"]]);
  assert.deepEqual(await killed("SIGKILL"), [137, null], "128+n for a signal that is the command's own affair");
  // What a shell makes of it.
  const report = spawnSync("sh", ["-c", `"$0" "$1" -- "$0" -e 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000)'; echo "status $?"`, process.execPath, CLI], { encoding: "utf8", env: { ...process.env, EARWIG_HOME: tempDir() } });
  assert.match(report.stdout, /status 143/);
  assert.match(report.stderr, /earwig · node · 0 hosts/, "the report comes out before earwig ends");
  const { child, done, out } = start(["-q", ...node('process.on("SIGTERM", () => process.exit(42)); setTimeout(() => {}, 5000); console.log("ready")')]);
  while (!out.stdout.includes("ready") && child.exitCode === null) await new Promise((r) => setTimeout(r, 20));
  child.kill("SIGTERM");
  assert.equal((await done).code, 42);
});

unixOnly("control characters in a file name do not reach the terminal or the log", async () => {
  const home = tempDir();
  const evil = join(tempDir(), "x\u001b]0;owned\u0007");
  const env = { EARWIG_HOME: home };
  const missing = await run(["-q", evil], { env });
  assert.equal(missing.code, 127);
  writeFileSync(evil, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const ran = await run([evil], { env });
  const [log = ""] = readdirSync(join(home, "sessions"));
  assert.match(readFileSync(join(home, "sessions", log), "utf8"), /"command":"x\?\]0;owned\?"/);
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", "20990101-000000-000-\u001b[2J.jsonl"), readFileSync(join(home, "sessions", log)));
  const listed = await run(["sessions"], { env });
  assert.doesNotMatch(missing.stderr + ran.stderr + listed.stdout + listed.stderr, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.match(listed.stdout, /20990101/);
});

test("--no-attribution records no process, and an unusable proxy setting is reported without its password", async () => {
  const parent = await parentProxy();
  const file = join(tempDir(), "report.json"); // Not stderr: Node 22 writes a warning of its own there.
  await run([`--json=${file}`, "--no-attribution", ...node(CLIENT, "a.test")], { env: parent.env });
  parent.close();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hosts[0].procs, { "(unattributed)": 1 });
  const warned = await run(["-q", ...node("")], { env: { ALL_PROXY: "socks5://user:hunter2@127.0.0.1:1" } });
  assert.match(warned.stderr, /socks5:\/\/127\.0\.0\.1:1/);
  assert.doesNotMatch(warned.stderr, /hunter2/);
});

test("--fail-on-direct leaves a failing command's status alone, and --no-attribution holds for direct connections too", async () => {
  const origin = await startHttpOrigin();
  const direct = `require("node:net").connect(${origin.port}, "127.0.0.1"); setTimeout(() => process.exit(7), 2500)`;
  const file = join(tempDir(), "report.json");
  const result = await run([`--json=${file}`, "--no-attribution", "--proxy-localhost", "--fail-on-direct", ...node(direct)]);
  await origin.close();
  const { direct: found } = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(found.map((d: { port: number; procs: object }) => [d.port, d.procs]), [[origin.port, { "(unattributed)": 1 }]]);
  assert.equal(result.code, 7);
});
