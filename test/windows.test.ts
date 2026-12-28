import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chainFor, labelFor, parseNetstatOwners, type ProcRow, programName } from "../src/attribution.js";
import { DirectionFilter, parseWindowsNetstat, ProcessFamily } from "../src/direct.js";
import { namesFile } from "../src/trace.js";
import { batchArgument, type Files, findProgram, npmShim, parseProcessList, splitCommandLine, windowsLaunch } from "../src/windows.js";
import { startEchoServer, startHttpOrigin, tempDir, windowsOnly } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

/** What npm 11 writes for a script and for a program. */
const SHIM = (body: string) => ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", body, ""].join("\r\n");
const NODE_SHIM = SHIM(
  ["", 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "", 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'].join("\r\n"),
);
const EXE_SHIM = SHIM('"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*');

const disk = (files: Record<string, string>): Files => ({ isFile: (path) => path.toLowerCase() in files, read: (path) => files[path.toLowerCase()] ?? "" });

test("Windows: a program is found by name, extension and PATH, and never in the current folder by accident", () => {
  const files = disk({ "c:\\work\\claude.exe": "", "c:\\a b\\claude.cmd": "", "c:\\bin\\claude.exe": "", "c:\\bin\\python3.12.exe": "", "c:\\work\\tools\\x.bat": "" });
  const env = { Path: '"C:\\a b";C:\\bin;', PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS" };
  const find = (program: string, more: object = {}) => findProgram(program, { ...env, ...more }, "C:\\work", files);
  assert.equal(find("claude"), "C:\\a b\\claude.cmd");
  assert.equal(find("claude.exe"), "C:\\bin\\claude.exe");
  assert.equal(find("claude", { Path: "C:\\elsewhere" }), undefined, "the one in the current folder is not meant");
  assert.equal(find(".\\claude"), "C:\\work\\claude.exe");
  assert.equal(find("tools/x"), "C:\\work\\tools\\x.bat");
  assert.equal(find("python3.12"), "C:\\bin\\python3.12.exe");
  assert.equal(find("nothing"), undefined);
});

test("Windows: what npm's batch files run is started directly", () => {
  assert.deepEqual(npmShim(NODE_SHIM), { target: "node_modules\\@openai\\codex\\bin\\codex.js", node: true });
  assert.deepEqual(npmShim(EXE_SHIM), { target: "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", node: false });
  assert.equal(npmShim(NODE_SHIM.replace("SETLOCAL", "SETLOCAL\r\nSET X=1")), undefined, "one that does more is run as it is");
  assert.equal(npmShim(NODE_SHIM.replace("%*", "--flag %*")), undefined);
  assert.equal(npmShim(EXE_SHIM.replace("%*", "\r\n%*")), undefined, "a line of its own is a command of its own");
  assert.equal(npmShim(EXE_SHIM.replace("claude.exe", "my  claude.exe"))?.target, "node_modules\\@anthropic-ai\\claude-code\\bin\\my  claude.exe", "a path keeps its spaces");
  assert.equal(npmShim(EXE_SHIM.replace("claude.exe", "claude")), undefined);
  const env = { PATH: "C:\\npm;C:\\nodejs" };
  const files = disk({ "c:\\npm\\codex.cmd": NODE_SHIM, "c:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js": "", "c:\\npm\\claude.cmd": EXE_SHIM, "c:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe": "", "c:\\nodejs\\node.exe": "", "c:\\npm\\gone.cmd": NODE_SHIM.replace("codex.js", "gone.js") });
  assert.deepEqual(windowsLaunch(["codex", 'say "hi" & more'], env, "C:\\", files), { file: "C:\\nodejs\\node.exe", args: ["C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js", 'say "hi" & more'] });
  assert.deepEqual(windowsLaunch(["claude", "-p", "two\nlines"], env, "C:\\", files), { file: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", args: ["-p", "two\nlines"] });
  assert.equal(windowsLaunch(["gone"], env, "C:\\", files).verbatim, true, "without its target, the batch file gets to say so itself");
  assert.throws(() => windowsLaunch(["gone", "two\nlines"], env, "C:\\", files), /line break/);
  assert.throws(() => windowsLaunch(["gone", "x".repeat(8200)], env, "C:\\", files), /8100 characters/);
  assert.throws(() => windowsLaunch(["missing"], env, "C:\\", files), { code: "ENOENT" });
  assert.throws(() => windowsLaunch(["./node_modules/@openai/codex/bin/codex.js"], env, "C:\\npm", files), /name the program that runs it/);
});

test("Windows: arguments for a batch file are quoted for cmd.exe, twice where a quote would confuse it", () => {
  assert.equal(batchArgument("C:\\src\\plain-1.txt"), "C:\\src\\plain-1.txt");
  assert.equal(batchArgument(""), '^"^"');
  assert.equal(batchArgument("a&b %PATH%"), '^"a^&b^ ^%PATH^%^"');
  assert.equal(batchArgument("C:\\a dir\\"), '^"C:\\a^ dir\\\\^"');
  assert.equal(batchArgument('"&x'), '^^^"\\^^^"^^^&x^^^"');
});

test("Windows: a command line is split into arguments", () => {
  assert.deepEqual(splitCommandLine('"C:\\Program Files\\nodejs\\node.exe" "C:\\a b\\x.js"  --flag "say \\"hi\\"" C:\\dir\\ "C:\\dir\\\\" ""'), ["C:\\Program Files\\nodejs\\node.exe", "C:\\a b\\x.js", "--flag", 'say "hi"', "C:\\dir\\", "C:\\dir\\", ""]);
  assert.deepEqual(splitCommandLine('node -e "a ""b"" c"'), ["node", "-e", 'a "b" c']);
  assert.deepEqual(splitCommandLine(""), []);
});

test("Windows: the list of processes is read, named, and only trusted where a parent is older than its child", () => {
  const row = (pid: number, ppid: number, name: string, line: string | null, born: number) => [pid, ppid, name, line, born];
  const table = parseProcessList(
    JSON.stringify([
      row(0, 0, "System Idle Process", null, 0),
      row(100, 7, "claude.exe", '"C:\\Users\\x\\.local\\bin\\claude.exe" -p "a secret question"', 1000),
      row(101, 100, "cmd.exe", 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx -y @scope/server"', 1010),
      row(102, 101, "node.exe", '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\x\\AppData\\Local\\npm-cache\\_npx\\ab\\node_modules\\some-mcp\\server.js" --key SECRET', 1020),
      row(103, 100, "My Tool.EXE", '"C:\\My Tool.EXE" C:\\clients\\acme', 1030),
      row(200, 300, "old.exe", null, 500),
      row(300, 1, "new.exe", null, 900),
    ]),
  );
  assert.deepEqual(chainFor(102, 100, table), ["claude", "cmd", "node server.js"]);
  assert.deepEqual(chainFor(103, 100, table), ["claude", "My Tool"]);
  assert.equal(table.get(200)?.ppid, 0, "300 started after 200, so it is not its parent but a later process with that id");
  assert.equal(programName("C:\\Users\\x\\bin\\codex.cmd", "win32"), "codex");
  assert.equal(programName(".\\tool.exe", "win32"), "tool");
  assert.equal(programName("tool.exe", "linux"), "tool.exe");
  assert.equal(labelFor("CMD", ["/c", "x"]), "CMD");
});

const NETSTAT = `
Aktive Verbindungen

  Proto  Lokale Adresse         Remoteadresse          Status           PID
  TCP    0.0.0.0:3000           0.0.0.0:0              ABH\u00d6REN         50
  TCP    127.0.0.1:50001        127.0.0.1:4000         HERGESTELLT     60
  TCP    127.0.0.1:4000         127.0.0.1:50001        HERGESTELLT     1
  TCP    192.168.0.5:50002      1.1.1.1:443            HERGESTELLT     60
  TCP    192.168.0.5:50003      1.1.1.1:443            SYN_GESENDET    60
  TCP    192.168.0.5:50004      1.1.1.1:443            WARTEND         0
  TCP    192.168.0.5:3000       192.168.0.9:7000       HERGESTELLT     50
  TCP    [::]:3000              [::]:0                 ABH\u00d6REN         50
  TCP    [fe80::1%12]:50005     [fe80::2%12]:22        HERGESTELLT     61
  UDP    0.0.0.0:123            *:*                                    70
`.replaceAll("\n", "\r\n");

test("Windows: netstat is read by its columns, in any language", () => {
  assert.deepEqual([...parseNetstatOwners(NETSTAT, 1, 4000)], [[50001, [60]]]);
  assert.deepEqual([...parseNetstatOwners(NETSTAT, 60, 4000)], [], "earwig's own sockets are left out");
  const table = parseWindowsNetstat(NETSTAT);
  assert.deepEqual(table?.listening, [{ family: 4, address: "0.0.0.0", port: 3000 }, { family: 6, address: "::", port: 3000 }]);
  const made = new DirectionFilter().outbound(table?.listening ?? [], table?.established ?? []);
  assert.deepEqual(made.map(({ pid, remote, port }) => [pid, remote, port]), [[60, "127.0.0.1", 4000], [1, "127.0.0.1", 50001], [60, "1.1.1.1", 443], [61, "fe80::2", 22]]);
  const other = parseWindowsNetstat("  TCP    [::]:50002   [::]:0   LISTENING   9\r\n  TCP    192.168.0.5:50002   1.1.1.1:443   ESTABLISHED   60\r\n");
  assert.equal(new DirectionFilter().outbound(other?.listening ?? [], other?.established ?? []).length, 1, "a listener for IPv6 only accepted no IPv4 connection");
  assert.equal(parseWindowsNetstat("Zugriff verweigert\r\n"), undefined, "a message is not an empty list");
});

test("Windows: a process whose parent has ended still belongs to the command", () => {
  const row = (pid: number, ppid: number): [number, ProcRow] => [pid, { pid, ppid, exe: "x", args: [] }];
  const family = new ProcessFamily(() => 0, true);
  family.update(new Map([row(10, 1), row(11, 10)]), [10], 999);
  family.update(new Map([row(12, 11), row(13, 12), row(20, 1)]), [10], 999);
  assert.deepEqual([...family.rows.keys()], [10, 11, 12, 13]);
  const reused = new ProcessFamily(() => 0, true);
  const born = (pid: number, ppid: number, at: number): [number, ProcRow] => [pid, { pid, ppid, exe: "x", args: [], born: at }];
  reused.update(new Map([born(10, 1, 100), born(11, 10, 110)]), [10], 999);
  reused.update(new Map([born(11, 1, 900), born(12, 11, 910)]), [10], 999);
  assert.deepEqual([...reused.rows.keys()], [10], "11 is another process now, and 12 its child");
  reused.update(new Map([born(10, 1, 950), born(13, 10, 960)]), [10], 999);
  assert.deepEqual([reused.members([10]), reused.has(10, [10]), reused.has(13, [10])], [[], false, false], "the same for the command itself");
  assert.deepEqual(new ProcessFamily(() => 0, true).members([10]), [{ pid: 10 }], "before it was seen, its number is all there is");
  const elsewhere = new ProcessFamily(() => 0);
  elsewhere.update(new Map([row(10, 1), row(11, 10)]), [10], 999);
  elsewhere.update(new Map([row(12, 11)]), [10], 999);
  assert.deepEqual([...elsewhere.rows.keys()], [10, 11], "elsewhere such an id says nothing");
});

test("on Windows, whoever gets the number of a process that has ended is not taken for it, nor are its children", () => {
  const born = (pid: number, ppid: number, at: number): [number, ProcRow] => [pid, { pid, ppid, exe: "x", args: [], born: at }];
  const seen = (now: () => number) => {
    const family = new ProcessFamily(now, true);
    family.update(new Map([born(10, 1, 100), born(11, 10, 110), born(20, 0, 50)]), [10], 999);
    return family;
  };
  const family = seen(() => 0);
  assert.equal(family.needsUpdate([11], [10]), true, "a member that connects may be somebody else by now");
  assert.equal(family.needsUpdate([], [10]), false);

  // 10 has ended. 11 is its child; 20 is older than 10, so its parent was an earlier process of that number.
  family.update(new Map([born(11, 10, 110), born(20, 10, 50)]), [10], 999);
  assert.deepEqual([10, 11, 20].map((pid) => family.has(pid, [10])), [true, true, false]);
  // Another process was 10 for a moment, too short to be seen, and has left 12 behind.
  family.update(new Map([born(11, 10, 110), born(12, 10, 300)]), [10], 999);
  assert.deepEqual([11, 12].map((pid) => family.has(pid, [10])), [true, false]);

  // Only a running process owns a connection there.
  assert.equal(family.ended(10), true, "a connection of 10 is not the member's any more");
  assert.equal(family.ended(11), false);
  family.update(new Map([born(10, 11, 400), born(11, 10, 110)]), [10], 999);
  assert.deepEqual([family.has(10, [10]), family.ended(10)], [true, false], "the next 10 is a member in its own right");
});

test("Windows: a file is recognised however its path is written", () => {
  const is = (text: string, cwd?: string) => namesFile(text, "C:\\Users\\x\\My Files\\a.txt", cwd, "C:\\Users\\x");
  for (const text of ["type C:\\Users\\x\\My Files\\a.txt", "cat 'c:/users/X/My Files/A.TXT'", "cat /c/Users/x/My\\ Files/a.txt", "cat ~/My\\ Files/a.txt", "open file:///C:/Users/x/My Files/a.txt"]) assert.equal(is(text), "path", text);
  assert.equal(is("type a.txt", "C:\\Users\\x\\My Files"), "path");
  assert.equal(is("type ..\\a.txt", "c:\\users\\x\\My Files\\deep"), "path");
  assert.equal(is('cd /d "C:\\Users\\x\\My Files" && type a.txt', "D:\\"), "path");
  assert.equal(is("type D:\\other\\a.txt", "C:\\Users\\x\\My Files"), undefined);
  assert.equal(is("type a.txt", "D:\\other"), "name");
  assert.equal(namesFile("type a.txt", "\\\\server\\share\\a.txt", "\\\\Server\\share"), "path");
  assert.equal(namesFile("cd \\server\\share && type a.txt", "\\\\server\\share\\a.txt", "C:\\work"), "name", "a folder of this machine");
  assert.equal(namesFile("cd //server/share && type a.txt", "\\\\server\\share\\a.txt", "C:\\work"), "path");
  assert.equal(namesFile("type //server/share/a.txt", "\\\\server\\share\\a.txt", "C:\\"), "path");
});

// From here on: on Windows itself.

interface Report {
  hosts: Array<{ host: string; conns: number; procs: Record<string, number> }>;
  direct: Array<{ port: number; procs: Record<string, number> }>;
  processes: unknown[];
  leftRunning?: number;
}
function earwig(args: string[], options: { home?: string; path?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string; report?: Report }> {
  const home = options.home ?? tempDir();
  const file = join(tempDir(), "report.json");
  const env: NodeJS.ProcessEnv = { ...process.env, EARWIG_HOME: home, NO_COLOR: "1" };
  for (const name of Object.keys(env)) if (/^(https?|all|no)_proxy$|^path$/i.test(name)) delete env[name];
  env.PATH = [options.path, process.env.PATH].filter(Boolean).join(";");
  const child = spawn(process.execPath, [CLI, `--json=${file}`, ...args], { cwd: home, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const said = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (said.stdout += chunk));
  child.stderr.on("data", (chunk: Buffer) => (said.stderr += chunk));
  return new Promise((resolve) =>
    child.on("close", (status) => {
      let report: Report | undefined;
      try {
        report = JSON.parse(readFileSync(file, "utf8")) as Report;
      } catch {
        // Nothing ran.
      }
      resolve({ status, ...said, ...(report ? { report } : {}) });
    }),
  );
}

windowsOnly("Windows: a program behind npm's batch file, a batch file and a plain program get their arguments as they are", async () => {
  const bin = tempDir();
  mkdirSync(join(bin, "node_modules", "tool"), { recursive: true });
  const show = join(bin, "node_modules", "tool", "show.js");
  writeFileSync(show, "console.log(JSON.stringify(process.argv.slice(2)))");
  writeFileSync(join(bin, "shim.cmd"), NODE_SHIM.replace("@openai\\codex\\bin\\codex.js", "tool\\show.js"));
  writeFileSync(join(bin, "batch.cmd"), `@echo off\r\n"${process.execPath}" "${show}" %*\r\n`);
  const args = ["plain", "two words", 'a "quoted" & b', "%PATH%", "100%", "a^b|c>d", "C:\\dir\\", "(x)!y!", ""];
  for (const command of [["shim"], ["batch"], [process.execPath, show]]) {
    const { status, stdout, stderr } = await earwig(["-q", "--", ...command, ...args], { path: bin });
    assert.deepEqual([status, JSON.parse(stdout || "null")], [0, args], `${command[0]}: ${stderr}`);
  }
  assert.equal((await earwig(["-q", "--", "batch", "a\nb"], { path: bin })).status, 126);
  const missing = await earwig(["no-such-command-here"]);
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /command not found/);
  writeFileSync(join(bin, "fails.cmd"), "@exit /b 7\r\n");
  assert.equal((await earwig(["-q", "--", "fails"], { path: bin })).status, 7);
});

windowsOnly("Windows: the report names the program behind a connection, also one that went around earwig", async () => {
  const [origin, outside] = [await startHttpOrigin("through"), await startEchoServer()];
  const script = `require("node:net").connect(${outside.port}, "127.0.0.1").on("error", () => {}); require("node:child_process").spawnSync("curl.exe", ["-sS", "http://127.0.0.1:${origin.port}/"], { stdio: "inherit" }); setTimeout(() => process.exit(), 1500);`;
  const { status, stdout, stderr, report } = await earwig(["-q", "--proxy-localhost", "--", process.execPath, "-e", script]);
  await Promise.all([origin.close(), outside.close()]);
  assert.deepEqual([status, stdout], [0, "through"], stderr);
  assert.deepEqual(report?.hosts.map(({ host, procs }) => [host, procs]), [["127.0.0.1", { curl: 1 }]]);
  assert.deepEqual(report?.direct.map(({ port, procs }) => [port, procs]), [[outside.port, { node: 1 }]]);
});

windowsOnly("Windows: a process that the command left running is counted, also when what started it has ended", async () => {
  const start = (code: string) => `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(code)}], { detached: true, stdio: "ignore", windowsHide: true }).unref();`;
  const stays = "setTimeout(() => {}, 9000)";
  const { status, stderr, report } = await earwig(["-q", "--", process.execPath, "-e", `${start(stays)} ${start(`${start(stays)} setTimeout(() => {}, 1500)`)} setTimeout(() => {}, 3500);`]);
  assert.equal(status, 0, stderr);
  assert.equal(report?.leftRunning, 2, stderr);
});

windowsOnly("Windows: Ctrl-C reaches the command, and earwig goes on to report", async () => {
  const dir = tempDir();
  const native = `$t = Add-Type -PassThru -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g); [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);'`;
  const powershell = (file: string) => ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(dir, file)];
  writeFileSync(join(dir, "press.ps1"), `${native}\n$null = $t::GenerateConsoleCtrlEvent(0, 0)\nStart-Sleep 10\n`);
  writeFileSync(join(dir, "job.js"), `process.on("SIGINT", () => process.exit(3)); require("node:child_process").spawn("powershell.exe", ${JSON.stringify(powershell("press.ps1"))}, { stdio: "ignore" }); setTimeout(() => process.exit(9), 30000);`);
  // Programs started by a program that ignores Ctrl-C ignore it as well, and what runs this test may be one. So that is undone first.
  writeFileSync(join(dir, "terminal.ps1"), `${native}\n$null = $t::SetConsoleCtrlHandler([IntPtr]::Zero, $false)\n& '${process.execPath}' '${CLI}' '--json=${join(dir, "report.json")}' -q -- '${process.execPath}' '${join(dir, "job.js")}'\n`);
  // A console of its own: the key press reaches nobody else.
  const terminal = spawn("powershell.exe", powershell("terminal.ps1"), { env: { ...process.env, EARWIG_HOME: dir }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  terminal.stderr.on("data", (chunk: Buffer) => (said += chunk));
  let report: { exitCode?: number } | undefined;
  for (let i = 0; i < 400 && !report; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as { exitCode?: number };
    } catch {
      // Not yet.
    }
  }
  terminal.kill();
  assert.equal(report?.exitCode, 3, said);
});

windowsOnly("Windows: --enforce says why there is none, and runs nothing", async () => {
  const { status, stdout, stderr } = await earwig(["--enforce", "--", process.execPath, "-e", 'console.log("ran")']);
  assert.deepEqual([status, stdout], [2, ""]);
  assert.match(stderr, /only an administrator .* WSL 2/);
});

windowsOnly("Windows: the helper that lists the processes ends with earwig", async () => {
  const child = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(new URL("../src/attribution.js", import.meta.url).href)}).then(async (m) => { const t = await m.readProcessTable("win32"); console.log([...t.values()].filter((row) => row.ppid === process.pid && row.exe === "powershell").map((row) => row.pid).join()); })`], { encoding: "utf8", windowsHide: true });
  const pid = Number(child.stdout.trim());
  assert.ok(pid > 0, child.stderr);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
