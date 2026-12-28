// How a run ends: what a key press reaches, what the shell around earwig gets
// to see, and which processes count as left behind.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir, unixOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Runs a bash script in a terminal of its own and types `keys` once the file `ready` is there. Resolves with what the terminal showed. */
function inTerminal(script: string, keys: string): Promise<{ screen: string; home: string }> {
  const home = tempDir();
  writeFileSync(join(home, "job.sh"), script);
  // `script` gives a program a terminal; its options differ between systems.
  const terminal = process.platform === "darwin" ? "script -q /dev/null bash job.sh" : `script -qec "bash job.sh" /dev/null`;
  const typist = `for i in $(seq 100); do [ -e ready ] && break; sleep 0.05; done; sleep 0.1; printf '${keys}'; for i in $(seq 60); do [ -e over ] && break; sleep 0.05; done`;
  const child = spawn("bash", ["-c", `{ ${typist}; } | ${terminal}`], { cwd: home, env: { ...process.env, EARWIG_HOME: home }, stdio: ["ignore", "pipe", "ignore"] });
  let screen = "";
  child.stdout.on("data", (chunk: Buffer) => (screen += chunk));
  return new Promise((resolve) => child.once("close", () => resolve({ screen, home })));
}
const wrapped = (program: string) => `${quote(process.execPath)} ${quote(CLI)} -q -- ${quote(process.execPath)} -e ${quote(program)}`;

unixOnly("Ctrl-C in a script that runs earwig ends the script, as it does without earwig", async () => {
  const { screen, home } = await inTerminal(
    `trap 'touch over' EXIT\necho BEGIN\n${wrapped(`require("node:fs").writeFileSync("ready", ""); setTimeout(() => {}, 5000)`)}\necho NEXT-STEP\n`,
    "\\003",
  );
  assert.match(screen, /BEGIN/);
  assert.doesNotMatch(screen, /NEXT-STEP/);
  const [log = ""] = readdirSync(join(home, "sessions"));
  assert.match(readFileSync(join(home, "sessions", log), "utf8"), /"type":"end".*"signal":"SIGINT"/, "the session is recorded to its end");
});

unixOnly("a command that a signal ended ends earwig by that signal, also when nobody reads its output any more", async () => {
  // `earwig … | cat`: Ctrl-C ends cat at once, and the shell goes by how both of them ended.
  const child = spawn(process.execPath, [CLI, "-q", "--", process.execPath, "-e", `console.log("ready"); setTimeout(() => {}, 5000)`], { env: { ...process.env, EARWIG_HOME: tempDir() }, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.stdout.destroy();
  process.kill(-(child.pid as number), "SIGINT");
  assert.deepEqual(await new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal]))), [null, "SIGINT"]);
});

unixOnly("a command that handles Ctrl-C and Ctrl-\\ gets each once and goes on, and so does the script", async () => {
  const program = `const n = {}; for (const s of ["SIGINT", "SIGQUIT"]) process.on(s, () => (n[s] = (n[s] ?? 0) + 1));
    require("node:fs").writeFileSync("ready", "");
    setTimeout(() => require("node:net").connect(new URL(process.env.HTTPS_PROXY).port, "127.0.0.1", () => { console.log("GOT", n.SIGINT, n.SIGQUIT, "and earwig is there"); process.exit(); }), 900)`;
  // No redirection reaches the terminal's keys: earwig may not decide by its streams.
  // Ctrl-\\ would end the script itself, with or without earwig, so the script has to handle it.
  const { screen } = await inTerminal(`trap : QUIT\n${wrapped(program)} </dev/null >out 2>err\ncat out\necho NEXT-STEP\ntouch over\n`, "\\003\\034");
  assert.match(screen, /GOT 1 1 and earwig is there/);
  assert.match(screen, /NEXT-STEP/);
});

/** Runs a program in a process group of its own, out of sight of the other test files. */
function apart(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string }> {
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const said = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) child[name].on("data", (chunk: Buffer) => (said[name] += chunk));
  return new Promise((resolve) => child.once("close", () => resolve(said)));
}

unixOnly("only what the command started counts as left behind, down to the last grandchild", async () => {
  const { stdout, stderr } = await apart([fileURLToPath(new URL("./left-behind.scene.js", import.meta.url))]);
  const known = ["child of ours", "our job in a daemon", "ours"];
  // On Linux every environment can be read, and one that was emptied leaves no trace.
  const all = [...known, ...(process.platform === "darwin" ? ["started with env -i"] : []), "system program of ours"];
  const { shown, ...rest } = JSON.parse(stdout || JSON.stringify(stderr));
  assert.deepEqual(rest, { found: all, unsure: shown ? [...known, "system program of ours"] : known });
});

unixOnly("a server is found through a parent that shows no environment, in a process group of its own too", async () => {
  // A coding agent gives each shell it opens its own group. /bin/bash hides its environment on macOS, as does `npm run`.
  const server = `${quote(process.execPath)} -e ${quote("setTimeout(() => {}, 10000)")}`;
  const agent = `require("node:child_process").spawn("/bin/bash", ["-c", ${JSON.stringify(`(cd . && ${server}; true) & sleep 0.3`)}], { detached: true, stdio: "ignore" }).on("exit", () => process.exit())`;
  const { stderr } = await apart([CLI, "-q", "--", process.execPath, "-e", agent], { EARWIG_HOME: tempDir() });
  assert.match(stderr, /2 processes that the command started were still running/);
});

unixOnly("the text of a command line is not taken for its environment", async () => {
  const { stderr } = await apart([CLI, "-q", "--", "sh", "-c", `(sh -c "PATH=/opt/x:/bin:/usr/bin; sleep 10; true") >/dev/null 2>&1 & sleep 0.2`], { EARWIG_HOME: tempDir() });
  assert.match(stderr, /process(es)? that the command started/);
});

unixOnly("a window that is closed does not end earwig while something the command left is still sending", async () => {
  const home = tempDir();
  // Holds a connection to earwig well beyond the second after which earwig says what it is waiting for.
  writeFileSync(join(home, "late.cjs"), `const s = require("node:net").connect(new URL(process.env.http_proxy).port, "127.0.0.1", () => { require("node:fs").writeFileSync("held", ""); setTimeout(() => s.destroy(), 2600); }); s.on("error", () => {});`);
  const wait = (file: string) => `n=0; while [ ! -e ${file} ] && [ $n -lt 80 ]; do sleep 0.1; n=$((n + 1)); done`;
  writeFileSync(join(home, "job.sh"), `touch ready; ${wait("closed")}; ${quote(process.execPath)} late.cjs >/dev/null 2>&1 & ${wait("held")}\n`);
  const command = `${quote(process.execPath)} ${quote(CLI)} -- nohup sh job.sh`;
  const terminal = process.platform === "darwin" ? `script -q /dev/null sh -c ${quote(command)}` : `script -qec ${quote(command)} /dev/null`;
  const window = spawn("bash", ["-c", `sleep 30 | ${terminal}`], { cwd: home, env: { ...process.env, EARWIG_HOME: home }, stdio: "ignore", detached: true });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await until(() => existsSync(join(home, "ready")));
  process.kill(-(window.pid as number), "SIGKILL"); // Whatever runs in the terminal has a process group of its own.
  await new Promise((resolve) => window.once("close", resolve));
  writeFileSync(join(home, "closed"), "");
  const log = () => readFileSync(join(home, "sessions", readdirSync(join(home, "sessions"))[0] ?? ""), "utf8");
  await until(() => log().includes('"type":"end"'));
  assert.match(log(), /"type":"end"/);
  assert.ok(existsSync(join(home, "held")), "there was something to wait for");
});

unixOnly("a server that a script left behind starts late is still reported", async () => {
  const run = async (script: string) => (await apart([CLI, "-q", "--", "sh", "-c", script], { EARWIG_HOME: tempDir() })).stderr;
  assert.match(await run("(sleep 0.6; sleep 4 & exec true) >/dev/null 2>&1 & true"), /1 process that the command started was still running/, "also with --quiet");
  assert.equal(await run("(sleep 0.3) >/dev/null 2>&1 & true"), "", "one that finished while earwig waited is not mentioned");
});
