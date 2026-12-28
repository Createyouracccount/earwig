import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fenceProfile, fenceSupported, parseRefusal, startProblem } from "../src/fence.js";
import { findUdpInode } from "../src/attribution.js";
import { askedName, refusal, unreachable } from "../src/fence-linux.js";
import { linuxOnly, macOnly, NODE, startHttpOrigin, tempDir, unixOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function earwig(args: string[], home = tempDir()) {
  const env: NodeJS.ProcessEnv = { ...process.env, EARWIG_HOME: home, NO_COLOR: "1" };
  for (const name of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(name)) delete env[name];
  return { home, ...spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: "utf8" }) };
}
/** Runs a script behind the fence and returns its output with earwig's report. */
function behind(script: string, options: string[] = []) {
  const file = join(tempDir(), "report.json");
  const result = earwig(["--enforce", ...options, `--json=${file}`, "-q", "--", process.execPath, "-e", script]);
  return { ...result, report: JSON.parse(readFileSync(file, "utf8")) };
}

test("what the system log says about a refusal is read, and other lines are not", () => {
  assert.deepEqual(parseRefusal("Sandbox: curl(812) deny(1) network-outbound remote:*:443\nearwig-x"), { program: "curl", pid: 812, kind: "connection", port: 443, count: 1 });
  assert.deepEqual(parseRefusal("Sandbox: My App (beta)(9) deny(1) network-outbound /private/var/run/mDNSResponder\nearwig-x"), { program: "My App (beta)", pid: 9, kind: "lookup", count: 1 });
  assert.deepEqual(parseRefusal("3 duplicate reports for Sandbox: nc(7) deny(1) network-outbound remote:*:53\nearwig-x"), { program: "nc", pid: 7, kind: "connection", port: 53, count: 3 });
  assert.equal(parseRefusal("Sandbox: curl(812) deny(1) file-read-data /etc/x\nearwig-x"), undefined);
  assert.equal(parseRefusal("something that mentions earwig-x"), undefined);
});

test("the tag cannot add rules to the profile", () => {
  assert.throws(() => fenceProfile('x"))(allow network*'));
  assert.match(fenceProfile("earwig-1", 4711), /localhost:4711/);
});

unixOnly("a command that cannot start is told apart before the sandbox is asked", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "plain"), "");
  chmodSync(join(dir, "plain"), 0o644);
  mkdirSync(join(dir, "folder"));
  assert.equal(startProblem("plain", dir), "EACCES");
  assert.equal(startProblem("./folder", dir, dir), "EACCES");
  assert.equal(startProblem("folder", dir), "ENOENT", "a shell does not find folders on the PATH either");
  assert.equal(startProblem("nothing", dir), "ENOENT");
  assert.equal(startProblem(process.execPath), undefined);
  writeFileSync(join(dir, "Jos\u00e9"), "");
  for (const [name, first, expected] of [["good", "#!/bin/sh", undefined], ["bad", "#! /no/such/interpreter -x", "ENOENT"], ["accents", `#!${join(dir, "Jos\u00e9")} -x`, undefined], ["dos", "#!/bin/sh\r", "ENOENT"]] as const) {
    writeFileSync(join(dir, name), `${first}\n`, { mode: 0o755 });
    assert.equal(startProblem(name, dir), expected);
  }
});

test("where there is no sandbox, --enforce says so and runs nothing", () => {
  assert.equal(fenceSupported("win32"), false);
  if (fenceSupported()) return;
  const result = earwig(["--enforce", "--", process.execPath, "-e", 'console.log("ran")']);
  assert.deepEqual([result.status, result.stdout], [2, ""]);
  assert.match(result.stderr, /--enforce is not available on/);
});

const REPORT = 'const say = (name) => (error) => console.log(name, error?.code ?? "ok");';

macOnly("--enforce: what does not go through earwig is refused, and the report names the program", async () => {
  // These addresses are reserved for examples, so nobody is there, should the fence have a hole.
  const { stdout, status, report } = behind(`${REPORT}
    const net = require("node:net"), dns = require("node:dns"), udp = require("node:dgram").createSocket("udp4");
    net.connect(443, "192.0.2.1").on("error", say("tcp")).on("connect", say("tcp"));
    net.connect(8443, "2001:db8::1").on("error", say("tcp6")).on("connect", say("tcp6"));
    udp.send("x", 53, "192.0.2.1", (error) => { say("udp")(error); udp.close(); });
    dns.lookup("example.com", say("name"));`);
  assert.equal(status, 0);
  assert.deepEqual(stdout.trim().split("\n").sort(), ["name ENOTFOUND", "tcp EPERM", "tcp6 EPERM", "udp EPERM"]);
  assert.equal(report.enforced, true);
  assert.deepEqual(report.refused.map((row: { kind: string; port?: number }) => row.port ?? row.kind).sort(), [443, 53, 8443, "lookup"]);
  for (const row of report.refused) assert.deepEqual(row.procs, { [NODE]: 1 });
  assert.equal(report.refusalsIncomplete, undefined);
  assert.deepEqual(report.direct, []);
  const apart = behind(`const { spawnSync } = require("node:child_process");
    spawnSync("curl", ["-m", "3", "--noproxy", "*", "https://192.0.2.1"]);
    spawnSync("curl", ["-m", "3", "--noproxy", "*", "http://example.com"]);`);
  assert.deepEqual(apart.report.refused.map((row: { kind: string; port?: number; procs: object }) => [row.kind, row.port, row.procs]).sort(), [["connection", 443, { curl: 1 }], ["lookup", undefined, { curl: 1 }]]);
});

macOnly("--enforce: traffic through earwig, this machine and ps go on as before", async () => {
  const origin = await startHttpOrigin("through");
  const { stdout, status, report } = await new Promise<ReturnType<typeof behind>>((resolve) =>
    // Not spawnSync: the server is in this process.
    {
      const file = join(tempDir(), "report.json");
      const home = tempDir();
      const child = spawn(process.execPath, [CLI, "--enforce", "--proxy-localhost", `--json=${file}`, "-q", "--", "sh", "-c", `curl -sS http://127.0.0.1:${origin.port}/; ps -o pid= -p $$ | wc -l; curl -sS --noproxy '*' http://127.0.0.1:${origin.port}/ 2>/dev/null; exit 7`], { env: { ...process.env, EARWIG_HOME: home } });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
      child.on("close", (status) => resolve({ stdout, status, report: JSON.parse(readFileSync(file, "utf8")) } as ReturnType<typeof behind>));
    },
  );
  await origin.close();
  assert.equal(status, 7, "the exit status is the command's own");
  assert.match(stdout, /^through\s*1\s*$/, "with --proxy-localhost, going around earwig to this machine is refused as well");
  assert.equal(report.hosts[0].conns, 1);
  assert.deepEqual(report.refused.map((row: { port: number; procs: object }) => [row.port, row.procs]), [[origin.port, { curl: 1 }]]);
});

macOnly("--enforce: a missing command, one that is not executable, and a sandbox inside a sandbox", async () => {
  const missing = earwig(["--enforce", "no-such-command-here"]);
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /command not found/);
  assert.equal(earwig(["--enforce", missing.home]).status, 126);
  const nested = earwig(["--enforce", "-q", "--", process.execPath, CLI, "--enforce", "--", "true"]);
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /cannot be nested/);
});

macOnly("--enforce: the report says that it was on, also when there was nothing to refuse", async () => {
  const { stderr, home } = earwig(["--enforce", "--", "true"]);
  assert.match(stderr, /other machines could be reached through earwig only\. No attempt to go around it was reported\./);
  const [session = "none"] = readdirSync(join(home, "sessions")).map((name) => name.slice(0, -".jsonl".length));
  const left = spawnSync("ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes("log stream") && line.includes(session));
  assert.deepEqual(left, [], "the reader of the system log ends with earwig");
});

// Linux.

/** A DNS query for the IPv4 address of a name. */
const query = (name: string) => Buffer.concat([Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...name.split(".").map((label) => Buffer.from([label.length, ...Buffer.from(label)])), Buffer.from([0, 0, 1, 0, 1])]);

test("a DNS query is read and refused, and anything else is left alone", () => {
  const asked = query("API.Example.com");
  assert.equal(askedName(asked), "api.example.com");
  const answer = refusal(asked) as Buffer;
  assert.deepEqual([answer.subarray(0, 2).toString("hex"), (answer[2] as number) >> 7, (answer[3] as number) & 15], ["1234", 1, 5]);
  assert.equal(refusal(answer), undefined, "an answer is not answered");
  assert.equal(refusal(Buffer.from("short")), undefined);
  assert.equal(askedName(asked.subarray(0, 15)), undefined, "cut off in the middle of the name");
  assert.equal(askedName(Buffer.concat([asked.subarray(0, 12), Buffer.from([0xc0, 0x0c])])), undefined, "a pointer, which no question has");
});

test("the kernel's counters and its list of UDP sockets are read", () => {
  const snmp = "Ip: Forwarding DefaultTTL OutNoRoutes ReasmTimeout\nIp: 2 64 3 0\nUdp: InDatagrams NoPorts InErrors\nUdp: 5 2 0\n";
  assert.equal(unreachable(snmp, "Ip6InReceives                   \t0\nIp6OutNoRoutes                  \t4\n"), 7);
  assert.equal(unreachable("", ""), 0);
  const udp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n 1041: 0100007F:B52C 0100007F:0035 01 00000000:00000000 00:00000000 00000000  1001        0 26371 2 0000000000000000 0\n";
  assert.equal(findUdpInode(udp, 0xb52c), "26371");
  assert.equal(findUdpInode(udp, 53), undefined);
  assert.equal(findUdpInode(udp + udp.replace("26371", "26372"), 0xb52c), undefined, "two sockets on one port: it could be either");
  assert.equal(findUdpInode(udp + udp, 0xb52c), "26371", "a line comes twice when another socket is opened while the list is read");
});

linuxOnly("--enforce: what does not go through earwig is refused, and the report names lookups and counts the rest", async () => {
  const { stdout, stderr, status, report } = behind(`${REPORT}
    const net = require("node:net"), dns = require("node:dns"), udp = require("node:dgram").createSocket("udp4");
    net.connect(443, "192.0.2.1").on("error", say("tcp")).on("connect", say("tcp"));
    net.connect(8443, "2001:db8::1").on("error", say("tcp6")).on("connect", say("tcp6"));
    udp.send("x", 53, "192.0.2.1", (error) => { say("udp")(error); udp.close(); });
    dns.lookup("example.com", say("name"));
    setTimeout(() => {}, 1300); // So that the kernel's counters are read more than once.`);
  assert.equal(status, 0, stderr);
  const v6 = existsSync("/proc/net/if_inet6"); // It can be switched off.
  assert.deepEqual(stdout.trim().split("\n").filter((line) => v6 || !line.startsWith("tcp6")).sort(), ["name EAI_AGAIN", "tcp ENETUNREACH", ...(v6 ? ["tcp6 ENETUNREACH"] : []), "udp ENETUNREACH"]);
  assert.equal(report.enforced, true);
  assert.deepEqual(report.refused.map((row: { kind: string; host?: string; count: number; procs: object }) => [row.kind, row.host, row.count, row.procs]).sort(), [
    ["connection", undefined, v6 ? 3 : 2, { "(unattributed)": v6 ? 3 : 2 }],
    ["lookup", "example.com", 1, { [NODE]: 1 }],
  ]);
  assert.equal(report.refusalsIncomplete, undefined);
  assert.deepEqual(report.direct, []);
  const child = behind('require("node:child_process").spawnSync("curl", ["-m", "3", "--noproxy", "*", "http://example.org"])');
  assert.deepEqual(child.report.refused.map((row: { host?: string; procs: object }) => [row.host, row.procs]), [["example.org", { curl: 1 }]]);
});

linuxOnly("--enforce: traffic through earwig goes on as before, and names its program; this machine is reached with --proxy-localhost only", async () => {
  const origin = await startHttpOrigin("through");
  const run = (options: string[], script: string) =>
    new Promise<{ stdout: string; status: number | null; report: { hosts: Array<{ host: string; conns: number; procs: object }>; processes: unknown[] } }>((resolve) => {
      const file = join(tempDir(), "report.json");
      const home = tempDir();
      const child = spawn(process.execPath, [CLI, "--enforce", ...options, `--json=${file}`, "-q", "--", "sh", "-c", script], { cwd: home, env: { ...process.env, EARWIG_HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
      child.on("close", (status) => resolve({ stdout, status, report: JSON.parse(readFileSync(file, "utf8")) }));
    });
  const url = `http://127.0.0.1:${origin.port}/`;
  const { stdout, status, report } = await run(["--proxy-localhost"], `curl -sS ${url}; echo; pwd; id -u; ps -o pid= -p $$ | wc -l; curl -sS -m 3 --noproxy '*' ${url} 2>/dev/null; exit 7`);
  assert.equal(status, 7, "the exit status is the command's own");
  const [body, folder = "", user, processes] = stdout.trim().split("\n");
  assert.deepEqual([body, user, processes?.trim()], ["through", String(process.getuid?.()), "1"]);
  assert.match(folder, /earwig-test-/, "the command starts in the folder it was called in");
  assert.deepEqual(report.hosts.map(({ host, conns, procs }) => [host, conns, procs]), [["127.0.0.1", 1, { curl: 1 }]]);
  const own = await run([], `${JSON.stringify(process.execPath)} -e 'require("node:http").createServer((q, a) => { a.end("own server"); process.exitCode = 0; setTimeout(() => process.exit(), 50) }).listen(8123, "127.0.0.1", () => {})' & sleep 0.5; curl -sS http://127.0.0.1:8123/; curl -sS -m 3 ${url} 2>/dev/null || echo " unreachable"; wait`);
  await origin.close();
  assert.equal(own.stdout.trim(), "own server unreachable");
});

linuxOnly("--enforce: a missing command, one that is not executable, and a machine that does not allow it", async () => {
  const missing = earwig(["--enforce", "no-such-command-here"]);
  assert.deepEqual([missing.status, earwig(["--enforce", missing.home]).status], [127, 126]);
  const bin = tempDir();
  writeFileSync(join(bin, "bwrap"), "#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n");
  chmodSync(join(bin, "bwrap"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  const refused = earwig(["--enforce", "--", "echo", "ran"]);
  process.env.PATH = before;
  assert.deepEqual([refused.status, refused.stdout], [1, ""]);
  assert.match(refused.stderr, /--enforce cannot work here: bwrap could not make a network for the command \(setting up uid map: Permission denied\)/);
  assert.throws(() => readdirSync(join(refused.home, "sessions")).forEach((name) => assert.fail(name)), /ENOENT/, "nothing ran, so there is no session");
});

linuxOnly("--enforce: earwig ends when it fails after the fence is up, and says so when it cannot hear of lookups", async () => {
  const home = tempDir();
  writeFileSync(join(home, "sessions"), "not a folder");
  const failed = spawnSync(process.execPath, [CLI, "--enforce", "--", "echo", "ran"], { env: { ...process.env, EARWIG_HOME: home }, encoding: "utf8", timeout: 20_000 });
  assert.deepEqual([failed.status, failed.stdout], [1, ""]);
  assert.match(failed.stderr, /cannot write a session log/);
  // Both ways to the port of a name server end in "permission denied": the one through bwrap, and the one through nsenter.
  const bin = tempDir();
  const real = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "bwrap"), `#!/bin/bash\nargs=()\nwhile [ $# -gt 0 ]; do if [ "$1" = --cap-add ]; then shift 2; else args+=("$1"); shift; fi; done\nexec ${real("bwrap")} "\${args[@]}"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "nsenter"), `#!/bin/bash\nfor a in "$@"; do [ "$a" = --keep-caps ] && exit 1; done\nexec ${real("nsenter")} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  const deaf = behind('const dns = require("node:dns"), udp = require("node:dgram").createSocket("udp4"); udp.send("x", 8125, "127.0.0.1", () => udp.close()); dns.lookup("example.com", (error) => console.log(error.code));');
  process.env.PATH = before;
  assert.match(deaf.stdout, /^E/);
  assert.deepEqual([deaf.report.refused, deaf.report.refusalsIncomplete], [[], true], "nothing is made up");
});

/** Of this build only: another earwig on the machine has helpers as well. */
const HELPER = fileURLToPath(new URL("../src/fence-inside.js", import.meta.url));

linuxOnly("--enforce: one fence inside another works, and nothing stays behind, however earwig ends", async () => {
  const nested = earwig(["--enforce", "--", process.execPath, CLI, "--enforce", "-q", "--", "echo", "inner"]);
  assert.deepEqual([nested.status, nested.stdout], [0, "inner\n"], nested.stderr);
  assert.match(nested.stderr, /other machines could be reached through earwig only\. No attempt to go around it was reported\./);
  const helpers = () => spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes(HELPER));
  assert.deepEqual(helpers(), []);
  const home = tempDir();
  const child = spawn(process.execPath, [CLI, "--enforce", "--", "sh", "-c", "echo up; exec sleep 5"], { cwd: home, env: { ...process.env, EARWIG_HOME: home }, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  assert.equal(helpers().length > 0, true);
  // The command goes on by itself, as it does without --enforce, and still has no other way out.
  child.kill("SIGKILL");
  for (let i = 0; i < 40 && helpers().length; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(helpers(), []);
});
