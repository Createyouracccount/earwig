import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { basename, dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allSettings, attach, attached, detached, isProxyVariable, lettingGo, localSettings, mainCheckout, markIn, proxyFromSettings, release, releaseSurely, update } from "../src/attach.js";
import { agentAbove, linuxProcRow } from "../src/attribution.js";
import { AgentWatcher } from "../src/steps.js";
import type { AgentEvent, SessionEvent } from "../src/types.js";
import { runWrapped } from "../src/run.js";
import { startEchoServer, startHttpOrigin, tempDir, unixOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
/** In a terminal, Ctrl-C reaches every process of the group in front, so earwig would not pass on one that only it gets. */
const OWN_GROUP = process.platform !== "win32";
/** Whoever runs these tests may be behind a proxy. */
const NO_PROXIES = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [[name, ""], [name.toLowerCase(), ""]]));
const env = { HTTPS_PROXY: "http://127.0.0.1:5", http_proxy: "http://127.0.0.1:5", NO_PROXY: "localhost", PATH: "/bin" };
const json = (text: string | undefined) => JSON.parse(text ?? "null") as { env?: Record<string, string>; permissions?: unknown };

test("the settings get the proxy and nothing else of the environment", () => {
  const text = attached('{"model":"opus","env":{"FOO":"1"}}', env, 42);
  const { EARWIG_ATTACHED, ...rest } = json(text).env ?? {};
  assert.deepEqual(rest, { FOO: "1", HTTPS_PROXY: env.HTTPS_PROXY, http_proxy: env.http_proxy, NO_PROXY: "localhost" });
  assert.deepEqual(markIn(text), { pid: 42, set: { HTTPS_PROXY: env.HTTPS_PROXY, http_proxy: env.http_proxy, NO_PROXY: "localhost" } });
  assert.equal((json(text) as { model?: string }).model, "opus");
  assert.ok(EARWIG_ATTACHED);
});

test("on the way back a variable gets the value the settings had, is left to another settings file, or is emptied", () => {
  const text = attached('{"env":{"HTTPS_PROXY":"http://own:1"}}', { ...env, HTTP_PROXY: "http://127.0.0.1:5" }, 42);
  const between = json(lettingGo(text, { HTTPS_PROXY: "http://user:secret@company:2", HTTP_PROXY: "http://user:secret@company:2" })).env ?? {};
  assert.equal(between.HTTPS_PROXY, "http://own:1");
  assert.equal("HTTP_PROXY" in between, false, "the value of the other file is not copied");
  assert.equal(between.http_proxy, "");
  assert.equal(between.NO_PROXY, "");
  assert.deepEqual(json(detached(lettingGo(text))), { env: { HTTPS_PROXY: "http://own:1" } });
});

test("what was changed in the settings meanwhile stays", () => {
  const during = { ...json(attached(undefined, env, 42, "file")), permissions: { allow: ["Bash(ls:*)"] } };
  assert.deepEqual(json(detached(JSON.stringify(during))), { permissions: { allow: ["Bash(ls:*)"] } });
  assert.equal(detached(attached(undefined, env, 42, "file")), undefined, "a file that earwig made and nobody used is not kept");
  assert.equal(detached(attached("{}", env, 42)), "{}\n", "one that was there is");
  // Another proxy, with and without one before.
  for (const had of ["{}", '{"env":{"HTTPS_PROXY":"http://old:1"}}']) {
    const text = attached(had, env, 42).replace('"HTTPS_PROXY": "http://127.0.0.1:5"', '"HTTPS_PROXY": "http://new:1"');
    assert.deepEqual(json(detached(lettingGo(text))), { env: { HTTPS_PROXY: "http://new:1" } });
    assert.deepEqual(json(detached(lettingGo(text.replace("http://new:1", "")))), had === "{}" ? {} : { env: { HTTPS_PROXY: "" } }, "one that was switched off does not come back");
    assert.deepEqual(json(detached(lettingGo(lettingGo(text)))), { env: { HTTPS_PROXY: "http://new:1" } }, "also when a second process has to finish it");
  }
});

test("the switches of --optout come and go with the proxy; without it, those in the settings are the user's", () => {
  const off = { ...env, DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
  const text = attached('{"env":{"DO_NOT_TRACK":"0"}}', off, 42);
  assert.equal(json(text).env?.DISABLE_TELEMETRY, "1");
  assert.equal(json(text).env?.DO_NOT_TRACK, "1");
  const between = json(lettingGo(text)).env ?? {};
  assert.equal(between.DISABLE_TELEMETRY, "", "an open session keeps a variable that only disappears");
  assert.equal(between.DO_NOT_TRACK, "0");
  assert.equal("DISABLE_TELEMETRY" in (json(lettingGo(text, { DISABLE_TELEMETRY: "1" })).env ?? {}), false, "it is on in another settings file, so it never goes away");
  assert.deepEqual(json(detached(lettingGo(text))), { env: { DO_NOT_TRACK: "0" } });

  const own = '{"env":{"DISABLE_TELEMETRY":"1"}}';
  const without = attached(own, env, 42);
  assert.equal(markIn(without)?.had, undefined);
  assert.equal(json(lettingGo(without)).env?.DISABLE_TELEMETRY, "1");
  assert.deepEqual(json(detached(lettingGo(without))), JSON.parse(own));
  assert.deepEqual(json(detached(lettingGo(without.replace(/"DISABLE_TELEMETRY": "1",\s*/, "")))), {}, "one that the user takes out meanwhile stays out");
});

test("the settings of a git worktree are those of the main checkout", () => {
  const folder = tempDir();
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: folder }).status, 0);
  git("init", "-q", "main");
  git("-C", "main", "commit", "-q", "--allow-empty", "-m", "x");
  git("-C", "main", "worktree", "add", "-q", "../tree");
  const main = join(folder, "main");
  // Windows has a short and a long name for the same folder.
  assert.equal(realpathSync.native(mainCheckout(join(folder, "tree"))), realpathSync.native(main));
  assert.equal(mainCheckout(main), main);
  // The order that Claude Code 2.1.358 was seen to go by.
  assert.deepEqual(allSettings(join(folder, "tree")).slice(1).map((file) => relative(realpathSync.native(folder), join(realpathSync.native(dirname(dirname(file))), ".claude", basename(file)))), [join("tree", ".claude", "settings.json"), join("tree", ".claude", "settings.local.json"), join("main", ".claude", "settings.local.json")]);
  assert.equal(allSettings(main).length, 3);
  assert.equal(mainCheckout(folder), folder);
});

test("settings that cannot be read are left alone", () => {
  for (const text of ["{ // a comment\n}", "[]", '{"env":[]}', "null"]) assert.throws(() => attached(text, env, 42), /Nothing was changed/);
  assert.equal(markIn(undefined), undefined);
  assert.deepEqual(markIn('{"env":{"EARWIG_ATTACHED":"?"}}'), { pid: 0 }, "a damaged mark is still one");
});

test("release puts a file back to the letter, and removes what earwig made", async () => {
  const folder = tempDir();
  const file = localSettings(folder);
  const original = attach(file, env, 42);
  assert.equal(original, undefined);
  const released = release(file, 42, original, 50);
  assert.equal(json(readFileSync(file, "utf8")).env?.HTTPS_PROXY, "", "an open session has to see it empty first, or it hangs");
  await released;
  assert.equal(existsSync(join(folder, ".claude")), false);

  const own = '{ "env": {"A":"1"},\n     "model": "opus" }';
  mkdirSync(join(folder, ".claude"));
  writeFileSync(file, own);
  const before = attach(file, env, 42);
  const during = readFileSync(file, "utf8");
  await release(file, 43, before, 0);
  assert.equal(readFileSync(file, "utf8"), during, "another earwig's settings are left to it");
  assert.throws(() => attach(file, env, 43), /another earwig/);
  await release(file, 42, before, 0);
  assert.equal(readFileSync(file, "utf8"), own);
  assert.deepEqual(readdirSync(join(folder, ".claude")), ["settings.local.json"]);
});

test("open sessions see the proxy go also when somebody has deleted the settings or put an older copy back", async () => {
  const file = join(tempDir(), ".claude", "settings.local.json");
  attach(file, env, 42);
  for (const own of [undefined, '{"model":"opus"}']) {
    if (own === undefined) rmSync(file);
    else writeFileSync(file, own);
    const released = releaseSurely(file, env, 42, "{}", 50);
    assert.equal(json(readFileSync(file, "utf8")).env?.HTTPS_PROXY, "");
    await released;
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : undefined, own);
  }
});

test("when somebody has taken out only the mark, what earwig wrote is not kept as the user's", async () => {
  const file = join(tempDir(), ".claude", "settings.local.json");
  for (const own of ['{"model":"opus"}', '{"env":{"DISABLE_TELEMETRY":"1","DO_NOT_TRACK":"0","HTTPS_PROXY":"http://own:1"}}']) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, own);
    const switches = { ...env, DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
    const original = attach(file, switches, 42);
    const settings = json(readFileSync(file, "utf8"));
    delete settings.env?.EARWIG_ATTACHED;
    writeFileSync(file, JSON.stringify({ ...settings, env: { ...settings.env, NEW: "1" } }));
    await releaseSurely(file, switches, 42, original, 0);
    const before = json(own);
    assert.deepEqual(json(readFileSync(file, "utf8")), { ...before, env: { ...before.env, NEW: "1" } });
  }
});

test("a file that an editor has just emptied is not taken for an empty one", async () => {
  const file = join(tempDir(), "settings.json");
  writeFileSync(file, '{"a":1}');
  const writer = spawn(process.execPath, ["-e", "const fs = require('fs'); fs.writeFileSync(process.argv[1], ''); console.log(); setTimeout(() => fs.writeFileSync(process.argv[1], '{\"b\":2}'), 300)", file]);
  await new Promise((resolve) => writer.stdout.once("data", resolve));
  update(file, (text) => `${text} `);
  assert.equal(readFileSync(file, "utf8"), '{"b":2} ');
});

test("what somebody else saves while earwig changes the settings is not undone", () => {
  const file = join(tempDir(), "settings.json");
  writeFileSync(file, '{"a":1}');
  const seen: Array<string | undefined> = [];
  update(file, (text) => {
    if (seen.push(text) === 1) writeFileSync(file, '{"a":1,"b":2}');
    return text?.replace("1", "3");
  });
  assert.equal(readFileSync(file, "utf8"), '{"a":3,"b":2}');
  assert.equal(seen.length, 2);
  writeFileSync(`${file}.earwig`, ""); // Left behind by an earwig that was cut off in just that moment.
  update(file, () => "{}");
  assert.equal(readFileSync(file, "utf8"), "{}");
  assert.equal(existsSync(`${file}.earwig`), false);
});

test("proxies in the settings: the later file wins, and earwig's own do not count", () => {
  const folder = tempDir();
  const files = ["user", "project", "local", "broken", "missing"].map((name) => join(folder, name));
  const [user = "", project = "", local = "", broken = ""] = files;
  writeFileSync(user, '{"env":{"HTTPS_PROXY":"http://a:1","NO_PROXY":"x","OTHER":"y"}}');
  writeFileSync(project, '{"env":{"HTTPS_PROXY":"http://b:2"}}');
  writeFileSync(local, attached('{"env":{"HTTP_PROXY":"http://c:3"}}', env, 42));
  writeFileSync(broken, "{");
  assert.deepEqual(proxyFromSettings(files), { HTTPS_PROXY: "http://b:2", NO_PROXY: "x", HTTP_PROXY: "http://c:3" });
  writeFileSync(local, readFileSync(local, "utf8").replace('"HTTPS_PROXY": "http://127.0.0.1:5"', '"HTTPS_PROXY": "http://new:4"'));
  assert.equal(proxyFromSettings(files).HTTPS_PROXY, "http://new:4", "but one that was changed while earwig is attached does");
});

test("agentAbove: the nearest Claude Code, not the one that started it", () => {
  const row = (pid: number, ppid: number, ...argv: string[]) => [pid, linuxProcRow(pid, `${pid} (x) S ${ppid} 0`, `${argv.join("\0")}\0`, undefined)] as const;
  const table = new Map([row(10, 1, "/Applications/Claude.app/Contents/MacOS/Claude"), row(11, 10, "claude"), row(12, 11, "zsh", "-c", "x"), row(13, 12, "/home/me/.local/bin/claude", "-p"), row(14, 13, "node", "mcp.js"), row(15, 1, "curl")]);
  assert.deepEqual([14, 13, 12, 10, 15, 99].map((pid) => agentAbove(pid, table)), [13, 13, 11, undefined, undefined, undefined]);
});

test("an agent that earwig did not start is found once it has come through earwig", async () => {
  const home = tempDir();
  mkdirSync(join(home, "sessions"));
  for (const pid of [1, 2]) writeFileSync(join(home, "sessions", `${pid}.json`), JSON.stringify({ sessionId: `session-${pid}` }));
  const events: AgentEvent[] = [];
  const watcher = new AgentWatcher({ rootPid: () => process.pid, env: { CLAUDE_CONFIG_DIR: home }, now: () => 0, emit: (event) => events.push(event), joined: new Set([2]) });
  await watcher.prepare();
  await watcher.finish();
  assert.deepEqual(events.map((event) => event.record), ["session-2"]);
});

/** Starts `earwig attach` and waits until the settings are there. */
async function startAttach(folder: string, home: string, variables: Record<string, string> = {}, ...options: string[]): Promise<{ child: ChildProcess; settings: () => Record<string, string>; ended: Promise<number | null> }> {
  const child = spawn(process.execPath, [CLI, "attach", folder, "--quiet", ...options], { env: { ...process.env, ...NO_PROXIES, EARWIG_HOME: home, CLAUDE_CONFIG_DIR: home, ...variables }, stdio: ["ignore", "inherit", "inherit"], detached: OWN_GROUP });
  const settings = () => {
    try {
      return json(readFileSync(localSettings(folder), "utf8")).env ?? {};
    } catch {
      return {};
    }
  };
  await until(() => Boolean(settings().HTTP_PROXY));
  return { child, settings, ended: new Promise((resolve) => child.once("exit", resolve)) };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(done(), "it did not happen in 10 seconds");
}

/** A request the way a program with these variables makes it. */
function request(proxy: string, url: string): Promise<number | undefined> {
  const { hostname, port } = new URL(proxy);
  return new Promise((resolve, reject) => {
    http.get({ hostname, port, path: url, headers: { host: new URL(url).host }, agent: false }, (response) => response.resume().on("end", () => resolve(response.statusCode))).on("error", reject);
  });
}

unixOnly("attach records and blocks what goes through the settings; Ctrl-C puts them back and waits for an answer that is on its way", async () => {
  const [folder, home] = [tempDir(), tempDir()];
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  const [origin, slow] = [await startHttpOrigin(), await startHttpOrigin("late", () => held)];
  const report = join(home, "report.json");
  const { child, settings, ended } = await startAttach(folder, home, {}, "--block", "blocked.example", `--json=${report}`);
  try {
    const proxy = settings().HTTP_PROXY as string;
    assert.equal(await request(proxy, `http://127.0.0.1:${origin.port}/`), 200);
    assert.equal(await request(proxy, "http://blocked.example/"), 403);
    // One by the name of claude is what the search for connections around earwig waits for.
    const get = `require("http").get({ port: ${new URL(proxy).port}, host: "127.0.0.1", path: "http://blocked.example/", headers: { host: "blocked.example" } }, (r) => r.resume()); setTimeout(() => process.exit(), 1500)`;
    symlinkSync(process.execPath, join(home, "claude"));
    await new Promise((resolve) => spawn(join(home, "claude"), ["-e", get], { stdio: "ignore" }).once("exit", resolve));
    const second = spawnSync(process.execPath, [CLI, "attach", folder], { env: { ...process.env, EARWIG_HOME: home, CLAUDE_CONFIG_DIR: home }, encoding: "utf8" });
    assert.equal(second.status, 1);
    assert.match(second.stderr, /another earwig \(process \d+\) is attached to .* press Ctrl-C in the terminal where it runs/);
    const late = request(proxy, `http://127.0.0.1:${slow.port}/`);
    await until(() => slow.requests.length === 1);
    child.kill("SIGINT");
    await until(() => !existsSync(join(folder, ".claude")));
    answer();
    assert.equal(await late, 200);
    assert.equal(await ended, 0);
    const { command, hosts, directScan, directLooks, warnings } = JSON.parse(readFileSync(report, "utf8")) as { command: string; warnings: string[]; directScan: boolean; directLooks: { done: number }; hosts: Array<{ host: string }> };
    assert.equal(command, "claude (attached)");
    assert.equal(directScan, true);
    assert.ok(directLooks.done > 0, "it came, so it was looked at");
    assert.deepEqual(hosts.map(({ host }) => host).sort(), ["127.0.0.1", "blocked.example"]);
    assert.match(warnings.join(), /nothing is blocked any more/, "who blocked something is told that it ends here");
  } finally {
    child.kill("SIGKILL");
    await Promise.all([origin.close(), slow.close()]);
  }
});

test("what goes around earwig in a session it did not start is found, but not what the session had before it came or makes after it was let go", async () => {
  const folder = tempDir();
  const servers = Object.fromEntries(await Promise.all(["own", "tool", "own2", "tool2", "after"].map(async (name) => [name, await startEchoServer()] as const)));
  const port = (name: string) => servers[name]?.port as number;
  // A program by the name of claude that connects when it is told to, by itself or in a child that runs from the start.
  // The child is started by the path of node: on Windows, `process.execPath` in the copy is claude.exe, and a claude is a session of its own.
  const bin = join(folder, process.platform === "win32" ? "claude.exe" : "claude");
  if (process.platform === "win32") copyFileSync(process.execPath, bin);
  else symlinkSync(process.execPath, bin);
  const dial = `const net = require("net"); process.on("disconnect", () => process.exit()); process.on("message", ({ to, proxy, child }) => { if (child) return tool.send({ to, proxy }); const s = net.connect(proxy ?? to, "127.0.0.1", () => { if (proxy) s.write("CONNECT 127.0.0.1:" + to + " HTTP/1.1\\r\\n\\r\\n"); }); s.on("error", () => {}); });`;
  const tool = `const tool = require("child_process").spawn(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(dial)}], { stdio: ["ignore", "ignore", "inherit", "ipc"] });`;
  const claude = spawn(bin, ["-e", tool + dial], { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, ...NO_PROXIES } });
  const events: SessionEvent[] = [];
  const direct = () => events.flatMap((event) => (event.type === "direct" ? [[event.port, event.proc?.chain[0], event.proc?.chain.length]] : []));
  const connected = async (name: string) => until(() => (servers[name]?.accepted() ?? 0) > 0);
  // Stands in for the process that keeps the settings: says where earwig listens, and ends when a file appears.
  const [address, end] = [join(folder, "address"), join(folder, "end")];
  const keeper = `const fs = require("fs"); process.on("SIGINT", () => {}); fs.writeFileSync(process.argv[1] + ".new", process.env.HTTP_PROXY); fs.renameSync(process.argv[1] + ".new", process.argv[1]); setInterval(() => fs.existsSync(process.argv[2]) && process.exit(), 50)`;
  const others = process.listeners("SIGINT");
  try {
    claude.send({ to: port("own") });
    claude.send({ to: port("tool"), child: true });
    await Promise.all([connected("own"), connected("tool")]);
    const run = runWrapped({ command: [process.execPath, "-e", keeper, address, end], attachedTo: folder, proxyLocalhost: true, lockfile: join(folder, "earwig.lock"), sessionsDir: join(folder, "sessions"), env: { ...process.env, ...NO_PROXIES, CLAUDE_CONFIG_DIR: folder }, stdio: "ignore", onEvent: (event) => events.push(event) });
    await until(() => existsSync(address));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(direct(), [], "nobody has come yet, so nobody is looked at");
    // A program that the session has started is as good a sign of it as the session itself.
    const proxy = Number(new URL(readFileSync(address, "utf8")).port);
    claude.send({ to: port("own"), proxy, child: true });
    await until(() => direct().length > 0);
    claude.send({ to: port("own"), proxy }); // One to earwig is none of its earlier ones.
    assert.deepEqual(direct(), [[port("tool"), "claude", 2]], "a tool that was there before does not know of earwig");
    await new Promise((resolve) => setTimeout(resolve, 1500)); // What the session opens while it comes is not counted either.
    claude.send({ to: port("own2") });
    claude.send({ to: port("tool2"), child: true });
    await until(() => direct().length > 2);
    assert.deepEqual(direct().slice(1).sort(), [[port("own2"), "claude", 1], [port("tool2"), "claude", 2]].sort());
    for (const listener of process.listeners("SIGINT")) if (!others.includes(listener)) (listener as (signal: string) => void)("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 300));
    claude.send({ to: port("after") });
    await connected("after");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    claude.kill();
    writeFileSync(end, "");
    const { summary } = await run;
    assert.equal(direct().length, 3, "after Ctrl-C the sessions are told to connect directly");
    assert.equal(summary.directEarlier, 1);
    assert.equal(summary.directLooks?.failed, 0);
  } finally {
    claude.kill();
    writeFileSync(end, "");
    await Promise.all(Object.values(servers).map((server) => server.close()));
  }
});

unixOnly("settings that have become unreadable are left alone, and earwig says what to do", async () => {
  const [folder, home] = [tempDir(), tempDir()];
  const report = join(home, "report.json");
  const { child, ended } = await startAttach(folder, home, {}, "--optout", "telemetry", `--json=${report}`);
  const broken = readFileSync(localSettings(folder), "utf8").replace(",", "");
  writeFileSync(localSettings(folder), broken);
  child.kill("SIGINT");
  assert.equal(await ended, 1);
  assert.equal(readFileSync(localSettings(folder), "utf8"), broken);
  const said = (JSON.parse(readFileSync(report, "utf8")) as { warnings: string[] }).warnings.join();
  assert.match(said, /not a settings file that earwig can read/, "and there is a report all the same");
  assert.doesNotMatch(said, /what they said before/);
});

unixOnly("of several that attach at once, one does", async () => {
  const [folder, home] = [tempDir(), tempDir()];
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, [CLI, "attach", folder, "--quiet"], { env: { ...process.env, EARWIG_HOME: home, CLAUDE_CONFIG_DIR: home }, stdio: "ignore", detached: OWN_GROUP }));
  const running = () => children.filter((child) => child.exitCode === null);
  try {
    await until(() => running().length === 1);
    assert.equal(markIn(readFileSync(localSettings(folder), "utf8"))?.pid, running()[0]?.pid);
    running()[0]?.kill("SIGINT");
    await until(() => running().length === 0);
    assert.equal(existsSync(localSettings(folder)), false);
  } finally {
    for (const child of children) child.kill("SIGKILL");
  }
});

unixOnly("attach --optout telemetry turns it off in the settings and on again; without it, the terminal's own switch is not passed on", async () => {
  const [folder, home] = [tempDir(), tempDir()];
  const report = join(home, "report.json");
  for (const [options, expected] of [[[], undefined], [["--optout", "telemetry"], "1"]] as const) {
    const { child, settings, ended } = await startAttach(folder, home, { DISABLE_TELEMETRY: "yes" }, ...options, `--json=${report}`);
    assert.equal(settings().DISABLE_TELEMETRY, expected);
    child.kill("SIGINT");
    await until(() => !settings().DISABLE_TELEMETRY);
    assert.equal(await ended, 0);
    assert.equal(existsSync(join(folder, ".claude")), false);
    const { warnings, optedOut } = JSON.parse(readFileSync(report, "utf8")) as { warnings: string[]; optedOut?: string[] };
    assert.deepEqual(optedOut, expected && ["telemetry"]);
    assert.equal(/leaves out some features/.test(warnings.join()), Boolean(expected), "what it takes along is said");
    assert.equal(/the settings say about telemetry what they said before/.test(warnings.join()), Boolean(expected));
  }
});

test("a proxy in the settings is gone through, whatever this terminal excepts from its own", async () => {
  const [folder, home, upstream] = [tempDir(), tempDir(), await startHttpOrigin()];
  mkdirSync(join(folder, ".claude"));
  writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ env: { HTTP_PROXY: `http://127.0.0.1:${upstream.port}` } }));
  const { child, settings } = await startAttach(folder, home, { NO_PROXY: "*" });
  try {
    assert.equal(await request(settings().HTTP_PROXY as string, "http://nowhere.invalid/"), 200);
    assert.equal(upstream.requests.length, 1);
  } finally {
    child.kill("SIGKILL");
    await until(() => !existsSync(localSettings(folder)));
    await upstream.close();
  }
});

unixOnly("`earwig claude` goes through a proxy that only its settings name; one in the environment comes first", async () => {
  const [folder, home, inSettings, inShell] = [tempDir(), tempDir(), await startHttpOrigin(), await startHttpOrigin()];
  try {
    mkdirSync(join(folder, ".claude"));
    writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ env: { HTTP_PROXY: `http://127.0.0.1:${inSettings.port}` } }));
    for (const name of ["claude", "other"]) writeFileSync(join(folder, name), `#!/bin/sh\nexec "${process.execPath}" -e 'const u = new URL(process.env.HTTP_PROXY); require("http").get({ host: u.hostname, port: u.port, path: "http://nowhere.invalid/" }, (r) => r.resume())'\n`, { mode: 0o755 });
    const run = async (program: string, variables: Record<string, string>) => {
      const child = spawn(process.execPath, [CLI, "--quiet", join(folder, program)], { cwd: folder, env: { ...without(process.env), EARWIG_HOME: home, CLAUDE_CONFIG_DIR: home, ...variables }, stdio: "ignore" });
      await new Promise((resolve) => child.once("exit", resolve));
      return [inSettings.requests.length, inShell.requests.length];
    };
    assert.deepEqual(await run("claude", {}), [1, 0]);
    assert.deepEqual(await run("other", {}), [1, 0], "other programs do not read those settings");
    assert.deepEqual(await run("claude", { HTTP_PROXY: `http://127.0.0.1:${inShell.port}` }), [1, 1]);
  } finally {
    await Promise.all([inSettings.close(), inShell.close()]);
  }
});

/** These variables without any about a proxy. */
function without(variables: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(variables).filter(([name]) => !isProxyVariable(name)));
}

test("the settings are put back when earwig is killed", async () => {
  const [folder, home] = [tempDir(), tempDir()];
  mkdirSync(join(folder, ".claude"));
  writeFileSync(localSettings(folder), '{"model":"opus"}');
  const { child } = await startAttach(folder, home);
  child.kill("SIGKILL");
  await until(() => !markIn(readFileSync(localSettings(folder), "utf8")));
  assert.deepEqual(JSON.parse(readFileSync(localSettings(folder), "utf8")), { model: "opus" });
});

test("what an earwig that was cut off has left behind is cleaned up", () => {
  const [folder, home] = [tempDir(), tempDir()];
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, EARWIG_HOME: home, CLAUDE_CONFIG_DIR: home }, encoding: "utf8" });
  assert.match(run("detach", folder).stdout, /not attached/);
  mkdirSync(join(folder, ".claude"));
  writeFileSync(localSettings(folder), attached('{"env":{"FOO":"1"}}', env, 2 ** 30));
  const { stdout, status } = run("detach", folder);
  assert.match(stdout, /^detached from /);
  assert.equal(status, 0);
  assert.deepEqual(json(readFileSync(localSettings(folder), "utf8")), { env: { FOO: "1" } });
  assert.equal(run("attach", join(folder, "nowhere")).status, 1);
  assert.equal(run("attach", folder, "--enforce").status, 2);
  const frozen = run("attach", folder, "--frozen");
  assert.equal(frozen.status, 1);
  assert.doesNotMatch(frozen.stderr, /attached to/, "said only when it is true");
});
