import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { Attributor, chainFor, findSocketInode, labelFor, linuxProcRow, parseLsof, parsePs, programName, openerOf, ownersIn, readProcessTable, readWithParents } from "../src/attribution.js";
import { httpThrough, macOnly, NODE, startHttpOrigin, startProxy, tempDir } from "./helpers.js";

test("programName skips version-named files and bundle folders", () => {
  assert.equal(programName("/usr/bin/curl"), "curl");
  assert.equal(programName("/Users/me/.local/share/claude/versions/2.1.346"), "claude");
  assert.equal(programName("/Applications/Claude.app/Contents/MacOS/Claude"), "Claude");
  assert.equal(programName("/opt/homebrew/Caskroom/codex/0.179.0/bin/codex"), "codex");
  assert.equal(programName("node"), "node");
});

test("labelFor keeps a script or subcommand name and drops everything else", () => {
  assert.equal(labelFor("/usr/bin/curl", ["-s", "https://example.com/?token=abc"]), "curl");
  assert.equal(labelFor("/usr/local/bin/node", ["/Users/me/.npm/_npx/ab12/node_modules/.bin/context7-mcp"]), "node context7-mcp");
  assert.equal(labelFor("/usr/local/bin/node", ["--max-old-space-size=4096", "server.js", "--port", "3000"]), "node server.js");
  assert.equal(labelFor("/usr/bin/npx", ["-y", "@upstash/context7-mcp"]), "npx @upstash/context7-mcp");
  assert.equal(labelFor("/usr/bin/git", ["fetch", "origin"]), "git fetch");
  assert.equal(labelFor("/usr/local/bin/agent", ["summarize-this-prompt-".repeat(30)]), "agent", "too long for a name");
  assert.equal(labelFor("/usr/bin/gh", ["api", "rate_limit"]), "gh api");
  assert.equal(labelFor("npm exec @upstash/context7-mcp", []), "npm exec @upstash/context7-mcp");
  assert.equal(labelFor("/usr/bin/pnpm", ["dlx", "some-mcp", "--token", "abc"]), "pnpm dlx some-mcp");
  assert.equal(labelFor("/usr/bin/npm", ["exec", "--", "pkg"]), "npm exec pkg");
  assert.equal(labelFor("npm view left-pad version", []), "npm view", "a process title that holds a command line is cut down too");
  assert.equal(labelFor("/usr/bin/python3", ["-m", "http.server"]), "python3 http.server");
  assert.equal(labelFor("/usr/bin/python3", ["-m", "http.server", "8000", "--bind", "127.0.0.1"]), "python3 http.server");
  assert.equal(labelFor("/bin/sh", ["-c", "curl https://example.com"]), "sh");
  // A script's folder can name a client or a project. A package's scope is part of its name.
  assert.equal(labelFor("/usr/local/bin/node", ["acme-merger/run.js"]), "node run.js");
  assert.equal(labelFor("/usr/bin/python3", ["acme-merger/deal.py", "x"]), "python3 deal.py");
  assert.equal(labelFor("/usr/local/bin/agent", ["x"]), "agent");
  assert.equal(labelFor("/usr/bin/git", ["x".repeat(65)]), "git", "too long to be a name");
  // Split at spaces by `ps`: part of a relative path must not pass for the script.
  const split = (exe: string, text: string) => labelFor(exe, text.split(" "), { exact: false });
  assert.equal(split("/usr/local/bin/node", "My Tool/server.mjs"), "node");
  assert.equal(split("/usr/local/bin/node", "server.mjs 8080"), "node server.mjs");
  assert.equal(split("/usr/local/bin/node", "server --port 1"), "node server");
  assert.equal(split("/usr/bin/python3", "-m http.server 8000"), "python3 http.server");
  assert.equal(split("/usr/bin/python3", "-m venv env"), "python3 venv");
  assert.equal(split("/usr/bin/npx", "some-mcp start"), "npx some-mcp");
  assert.equal(labelFor("/usr/bin/python3.12", ["server.py", "--port", "1"]), "python3.12 server.py", "a versioned interpreter is still an interpreter");
  assert.equal(labelFor("/usr/bin/pip3", ["install", "requests"]), "pip3 install");
  assert.equal(labelFor("/usr/bin/node-24", ["server.js", "--port", "1"]), "node-24 server.js");
  assert.equal(labelFor("/usr/bin/java", ["-jar", "/opt/tools/server.jar", "--port", "1"]), "java server.jar");
  // A folder can be named after a client, whichever program is given the path.
  assert.equal(labelFor("/usr/bin/java", ["-jar", "clients/acme/app.jar"]), "java app.jar");
  assert.equal(labelFor("/opt/bin/bun", ["clients/acme/run.ts"]), "bun run.ts");
  assert.equal(labelFor("/opt/bin/npx", ["clients/acme/cli.js"]), "npx cli.js");
  assert.equal(labelFor("/opt/bin/bun", ["@clients/acme/run.ts"]), "bun run.ts");
  assert.equal(labelFor("/opt/bin/bunx", ["@acme/tool", "x"]), "bunx @acme/tool");
  assert.equal(labelFor("node", ["@client/app.js"]), "node app.js", "a folder, not a scope");
  // The end of a URL or of a sentence is not the name of anything.
  for (const [program, ...args] of [
    ["npx", "https://host.test/dl/SECRET"],
    ["npx", "https://SECRET@host.test"],
    ["npx", "tell me about acme/SECRET"],
    ["npx", "git@host.test:acme/SECRET"],
    ["bun", "https://host.test/SECRET.ts"],
    ["node", "https://host.test/SECRET.js"],
    ["npm", "exec", "https://host.test/SECRET"],
    ["yarn", "dlx", "https://host.test/SECRET"],
  ] as [string, ...string[]][])
    for (const exact of [true, false]) assert.doesNotMatch(labelFor(program, args, { exact }), /SECRET/, `${program} ${args.join(" ")}`);
});

test("linuxProcRow reads the parent pid past odd command names and prefers argv[0] over the resolved executable", () => {
  const row = linuxProcRow(42, "42 (weird) name) S 7 42 42 0 -1", "sh\0-c\0curl example.com\0", "/usr/bin/dash");
  assert.deepEqual(row, { pid: 42, ppid: 7, exe: "sh", args: ["-c", "curl example.com"], exact: true });
  assert.equal(labelFor(row.exe, row.args), "sh", "Ubuntu's /bin/sh is dash; the label keeps the name the process was started under");
  assert.equal(linuxProcRow(2, "2 (kthreadd) S 0 0 0", "", undefined).exe, "");
  assert.equal(linuxProcRow(9, "9 (app) S 1 9 9", "", "/opt/app/bin/app").exe, "/opt/app/bin/app");
});

test("labelFor never leaks option values, URLs or secrets", () => {
  for (const flag of ["--eval=run()", "--print=x", "--eval", "-e", "-pe"]) assert.equal(labelFor("node", [flag, "SECRET"]), "node", flag);
  assert.equal(labelFor("node", ["--env-file=.env", "server.js"]), "node server.js");
  assert.equal(labelFor("/usr/bin/node", ["-e", "fetch('https://x.test/?key=SECRET')"]), "node");
  assert.equal(labelFor("/usr/bin/git", ["clone", "https://user:token@github.com/a/b.git"]), "git clone");
  assert.equal(labelFor("/usr/bin/npm", ["--registry=https://r.test", "install"]), "npm install");
  assert.equal(labelFor("/usr/bin/python3", ["API_KEY=abc"]), "python3");
  // An option's value arrives as its own token; it must never be mistaken for a subcommand.
  assert.equal(labelFor("/usr/bin/npm", ["--otp", "123456", "publish"]), "npm");
  assert.equal(labelFor("/usr/bin/gh", ["--hostname", "ghe.corp.test", "api", "user"]), "gh");
  assert.equal(labelFor("/usr/bin/node", ["-r", "dotenv/config", "server.js"]), "node");
  assert.equal(labelFor("npm --token s3cr3t publish", []), "npm", "the same holds for a rewritten process title");
  assert.equal(labelFor("/usr/bin/node", ["--enable-source-maps", "--no-warnings", "server.js"]), "node server.js", "flags known to stand alone are skipped");
  // A flag is only skipped for the program it belongs to.
  assert.equal(labelFor("/usr/bin/node", ["--trace-event-categories", "SECRET"]), "node");
  assert.equal(labelFor("/usr/bin/ruby", ["-I", "PRIVATE"]), "ruby");
  assert.equal(labelFor("/usr/bin/npm", ["-m", "private-message", "version", "patch"]), "npm");
  assert.equal(labelFor("/usr/bin/npm", ["-gy", "install"]), "npm", "combined short flags are not guessed at");
  // npm lets a switch take an explicit value; that word must not become the label.
  assert.equal(labelFor("npm", ["--yes", "false", "install"]), "npm");
  assert.equal(labelFor("npm", ["-g", "TRUE", "install"]), "npm");
  assert.equal(labelFor("npm", ["--yes", "null", "install"]), "npm");
  assert.equal(labelFor("npm", ["--yes", "42", "install"]), "npm");
  assert.equal(labelFor("npm", ["--yes", "install"]), "npm install");
  assert.equal(labelFor("/usr/bin/python3", ["-m", "http.server"]), "python3 http.server", "a module name after -m is a name, not a switch value");
  // A script keeps its name however long the path in front of it is.
  assert.equal(labelFor("/usr/bin/node", [`/${"deep/".repeat(20)}server.js`, "--port", "1"]), "node server.js");
  assert.equal(labelFor("", ["--token", "SECRET"]), "(unknown)");
  assert.doesNotMatch(labelFor("/tmp/\x1b[31mevil", []), /\x1b/, "control characters are replaced");
});

test("parseLsof maps each client source port to its owners and ignores our own end", () => {
  const output = ["p100", "cnode", "f14", "n127.0.0.1:8080->127.0.0.1:54215", "p200", "ccurl", "f5", "n127.0.0.1:54215->127.0.0.1:8080", "p300", "cgit", "f7", "n127.0.0.1:54300->127.0.0.1:8080", ""].join("\n");
  const byPort = parseLsof(output, 100, 8080);
  assert.deepEqual(byPort.get(54215), [200]);
  assert.deepEqual(byPort.get(54300), [300]);
  assert.equal(byPort.has(8080), false);
  // Another process using the same local port towards another address is not the proxy's client, in either order.
  const mine = ["p10", "f3", "n127.0.0.1:51234->127.0.0.1:52000"];
  const other = ["p11", "f4", "n192.168.1.2:51234->203.0.113.1:443", "p12", "f5", "n[::1]:51234->[::1]:52000"];
  assert.deepEqual(parseLsof([...mine, ...other].join("\n"), 1, 52000).get(51234), [10]);
  assert.deepEqual(parseLsof([...other, ...mine].join("\n"), 1, 52000).get(51234), [10]);
});

test("a socket that a child inherited belongs to the process that opened it", () => {
  const table = parsePs(["  10     1 /bin/sh", "  20    10 /usr/bin/python3", "  30    20 /bin/sleep", "  40    10 /usr/bin/other"].join("\n"), "");
  assert.equal(openerOf([30, 20], table), 20, "sleep only inherited it");
  assert.equal(openerOf([20, 30], table), 20);
  assert.equal(openerOf([30], table), 30);
  assert.equal(openerOf([], table), undefined);
});

test("a script path with spaces is found whole, or not guessed at", () => {
  const files = new Set(["/x/Application Support/Ext/mcp-alpha.js"]);
  const label = (args: string) => labelFor("/usr/bin/node", args.split(" "), { exact: false, isFile: (path) => files.has(path) });
  assert.equal(label("/x/Application Support/Ext/mcp-alpha.js --port 1"), "node mcp-alpha.js");
  assert.equal(label("/x/Application Support/Ext/gone.js"), "node", "a piece of a folder name says nothing");
  assert.equal(label("/x/plain/gone.js --token abc"), "node gone.js", "nothing that could belong to the path follows it");
  assert.equal(labelFor("/Library/Frameworks/Python.app/Contents/MacOS/Python", ["/tmp/mcp_alpha.py"]), "Python mcp_alpha.py");
});

test("parsePs keeps executable paths that contain spaces", () => {
  const comm = ["  501     1 /Users/me/Library/Application Support/Tool/bin/agent", "  502   501 /usr/bin/curl"].join("\n");
  const args = ["  501 /Users/me/Library/Application Support/Tool/bin/agent --flag value", "  502 curl -s https://example.com"].join("\n");
  const table = parsePs(comm, args);
  assert.deepEqual(table.get(501), { pid: 501, ppid: 1, exe: "/Users/me/Library/Application Support/Tool/bin/agent", args: ["--flag", "value"] });
  assert.equal(table.get(502)?.ppid, 501);
  assert.deepEqual(table.get(502)?.args, ["-s", "https://example.com"]);
});

test("chainFor lists labels from the wrapped command down, or just the process if it is detached", () => {
  const table = new Map([
    [10, { pid: 10, ppid: 1, exe: "/usr/bin/agent", args: [] }],
    [11, { pid: 11, ppid: 10, exe: "/bin/sh", args: ["-c", "x"] }],
    [12, { pid: 12, ppid: 11, exe: "/usr/bin/curl", args: [] }],
    [99, { pid: 99, ppid: 1, exe: "/usr/bin/other", args: [] }],
  ]);
  assert.deepEqual(chainFor(12, 10, table), ["agent", "sh", "curl"]);
  assert.deepEqual(chainFor(10, 10, table), ["agent"]);
  assert.deepEqual(chainFor(99, 10, table), ["(detached)", "other"]);
  assert.deepEqual(chainFor(99, undefined, table), ["other"]);
  assert.deepEqual(chainFor(12345, 10, table), []);
});

test("findSocketInode reads the Linux /proc/net/tcp format", () => {
  const tcp = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0000000000000000 100 0 0 10 0",
    "   1: 0100007F:D3C7 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 22222 1 0000000000000000 20 4 30 10 -1",
    "   2: 0100007F:1F90 0100007F:D3C7 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0000000000000000 20 4 30 10 -1",
  ].join("\n");
  // 0xD3C7 = 54215 is the client; 0x1F90 = 8080 is the proxy.
  assert.equal(findSocketInode(tcp, 54215, 8080, true), "22222");
  assert.equal(findSocketInode(tcp, 54216, 8080, true), undefined);
  // The same lookup on a big-endian machine, in tcp and in tcp6's IPv4-mapped form.
  assert.equal(findSocketInode("0: 7F000001:D3C7 7F000001:1F90 01 0 0 0 1000 0 222", 54215, 8080, false), "222");
  assert.equal(findSocketInode("0: 00000000000000000000FFFF7F000001:D3C7 00000000000000000000FFFF7F000001:1F90 01 0 0 0 1000 0 333", 54215, 8080, false), "333");
  assert.equal(findSocketInode("0: 7F000001:D3C7 7F000001:1F90 01 0 0 0 1000 0 222", 54215, 8080, true), undefined);
  // The same two port numbers towards another address belong to someone else's connection.
  const decoy = "   0: 0A00000F:D3C7 5DB8D822:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000000000000000 20 4 30 10 -1";
  assert.equal(findSocketInode([decoy, tcp].join("\n"), 54215, 8080, true), "22222");
  const mapped = "   0: 0000000000000000FFFF00000100007F:D3C7 0000000000000000FFFF00000100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 20 4 30 10 -1";
  assert.equal(findSocketInode(mapped, 54215, 8080, true), "44444", "tcp6 lists IPv4 loopback as a mapped address");
});

test("ownersIn: only connections to the proxy on 127.0.0.1 count, and none of earwig's own", () => {
  const socket = (pid: number, localPort: number, remote = "127.0.0.1", port = 8080) => ({ pid, local: "127.0.0.1", localPort, remote, port });
  const sockets = [socket(7, 50001), socket(8, 50001, "10.0.0.15"), socket(8, 50001, "127.0.0.2"), socket(8, 50001, "127.0.0.1", 8081), socket(99, 50002), socket(0, 50003), socket(9, 50004)];
  assert.deepEqual([...ownersIn(sockets, [50001, 50002, 50003], 99, 8080)], [[50001, [7]]]);
});

const hasCurl = spawnSync("curl", ["--version"]).status === 0;

test("a real child process is attributed through the proxy", { skip: !hasCurl }, async () => {
  await readProcessTable(); // On Windows the first answer can take seconds, and earwig asks before it starts a command.
  const origin = await startHttpOrigin("ok");
  let childPid: number | undefined;
  let proxyPort = 0;
  const attributor = new Attributor({ rootPid: () => childPid, proxyPort: () => proxyPort });
  const harness = await startProxy({ attribute: (port) => attributor.lookup(port), attributionTimeoutMs: 3000 });
  proxyPort = harness.port;
  try {
    // An earlier connection, so that whatever is remembered of it is older than the process below.
    await httpThrough(harness.port, `http://127.0.0.1:${origin.port}/`);
    // sh starts curl, so the chain should read sh > curl. The trailing `true`
    // stops the shell from replacing itself with curl.
    const child = spawn("sh", ["-c", `curl -s -o /dev/null --proxy http://127.0.0.1:${harness.port} http://127.0.0.1:${origin.port}/; true`], { stdio: "ignore" });
    childPid = child.pid;
    await new Promise((resolve) => child.once("exit", resolve));
    await harness.waitForCloses(2);
    const proc = harness.opens()[1]?.proc;
    assert.ok(proc, "the connection should be attributed to a process");
    assert.equal(proc.label, "curl");
    // On Windows, the sh of Git is a small program that starts another shell.
    assert.deepEqual([proc.chain[0], proc.chain.at(-1), proc.chain.slice(1, -1).filter((label) => !/^(?:ba)?sh$/.test(label))], ["sh", "curl", []]);
  } finally {
    await harness.close();
    await origin.close();
  }
});

/** What `script` does with `$PROXY` and `$ORIGIN` in it, as the names and chains that earwig gives to its connections. */
async function namesOf(script: string, connections: number): Promise<Array<{ pid: number; label: string; chain: string[] } | undefined>> {
  const origin = await startHttpOrigin("ok");
  let childPid: number | undefined;
  let proxyPort = 0;
  const attributor = new Attributor({ rootPid: () => childPid, proxyPort: () => proxyPort });
  const harness = await startProxy({ attribute: (port) => attributor.lookup(port), attributionTimeoutMs: 3000 });
  proxyPort = harness.port;
  try {
    const child = spawn("/bin/bash", ["-c", script], { stdio: "ignore", env: { ...process.env, PROXY: String(harness.port), ORIGIN: `http://127.0.0.1:${origin.port}/` } });
    childPid = child.pid;
    await new Promise((resolve) => child.once("exit", resolve));
    await harness.waitForCloses(connections);
    return harness.opens().map((open) => open.proc);
  } finally {
    await harness.close();
    await origin.close();
  }
}

macOnly("a process that has become another program has the new name from then on", async () => {
  const ask = 'printf "GET $ORIGIN HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n" >&3; while read -r line; do :; done <&3; exec 3>&-';
  const [first, second] = await namesOf(`exec 3<>/dev/tcp/127.0.0.1/$PROXY; ${ask}; exec curl -s --proxy http://127.0.0.1:$PROXY $ORIGIN`, 2);
  assert.deepEqual([first?.label, second?.label], ["bash", "curl"]);
  assert.equal(first?.pid, second?.pid);
});

macOnly("when the process that used a connection last has ended, the one that holds it is named", async () => {
  const [proc] = await namesOf('exec 3<>/dev/tcp/127.0.0.1/$PROXY; /usr/bin/printf "GET $ORIGIN HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n" >&3; read -r line <&3; sleep 0.2', 1);
  assert.match(proc?.chain.join(" > ") ?? "", /^bash(?: > printf)?$/);
});

macOnly("a child that was handed an open connection is named as the one that uses it", async () => {
  const [proc] = await namesOf('exec 3<>/dev/tcp/127.0.0.1/$PROXY; /usr/bin/printf "GET $ORIGIN HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n" >&3; cat <&3', 1);
  // Whichever used it last when earwig looked, or bash itself when that one has ended.
  assert.match(proc?.chain.join(" > ") ?? "", /^bash(?: > (?:printf|cat))?$/);
});

macOnly("connections that come all at once are all named", async () => {
  const names = await namesOf("for i in $(seq 40); do curl -s --proxy http://127.0.0.1:$PROXY $ORIGIN & done; wait", 40);
  assert.deepEqual(names.map((proc) => proc?.chain), Array.from({ length: 40 }, () => ["bash", "curl"]));
  assert.equal(new Set(names.map((proc) => proc?.pid)).size, 40);
});

macOnly("where netstat is of no use, lsof names the process", async () => {
  const before = process.env.PATH;
  const bin = tempDir();
  writeFileSync(join(bin, "netstat"), "#!/bin/sh\necho 'tcp4 0 0 127.0.0.1.50001 127.0.0.1.8080 ESTABLISHED 131072 131072 812 0'\n", { mode: 0o755 });
  try {
    process.env.PATH = `${bin}${delimiter}${before}`;
    const [proc] = await namesOf("curl -s --proxy http://127.0.0.1:$PROXY $ORIGIN; true", 1);
    assert.deepEqual(proc?.chain, ["bash", "curl"]);
  } finally {
    process.env.PATH = before;
  }
});

macOnly("readWithParents: what was learned before only says where to look", async () => {
  const child = spawn("sleep", ["5"], { stdio: "ignore" });
  const gone = spawnSync("true").pid;
  const pid = child.pid as number;
  try {
    for (const parents of [new Map(), new Map([[pid, gone], [gone, pid]]), new Map([[pid, process.pid], [process.pid, 1]])]) {
      const table = await readWithParents([pid, gone], process.pid, parents);
      assert.deepEqual([...table.keys()].sort(), [pid, process.pid].sort());
      assert.deepEqual(chainFor(pid, process.pid, table).at(-1), "sleep");
      assert.equal(table.get(pid)?.ppid, process.pid);
      assert.deepEqual([parents.get(pid), parents.has(gone)], [process.pid, false]);
    }
    const all = await readWithParents([pid], undefined, new Map());
    assert.ok(all.has(process.ppid), "without a place to stop it goes to the top");
    assert.equal(all.get(process.pid)?.exe.endsWith(NODE), true);
  } finally {
    child.kill();
  }
});

test("labelFor: a rewritten process title is cut at the program, even when it starts with a path", () => {
  const isFile = (path: string) => path === "/usr/bin/node" || path === "/Applications/Some App/bin/tool";
  assert.equal(labelFor("/usr/bin/node --token SECRET", [], { isFile }), "node");
  assert.equal(labelFor("/usr/bin/node server.js --token SECRET", [], { isFile }), "node server.js");
  assert.equal(labelFor("/Applications/Some App/bin/tool", ["--flag"], { isFile }), "tool", "a real path with spaces is still one program");
  assert.equal(labelFor("/Applications/Some App/bin/tool sub", [], { isFile }), "tool");
  assert.equal(labelFor("/gone/away prog SECRET", [], { isFile: () => false }), "away", "with nothing to check against, only the first word is used");
});

test("labelFor: words split from a flat command line are trusted less than real argv entries", () => {
  // `ps` on macOS prints one string, so `--message="hello SECRET"` arrives as two words.
  assert.equal(labelFor("/bin/npm", ["--message=hello", "SECRET", "publish"], { exact: false }), "npm");
  assert.equal(labelFor("/bin/npm", ["--registry=https://r.test", "install"], { exact: true }), "npm install");
  const table = parsePs("  7     1 /bin/npm", "  7 /bin/npm --message=hello SECRET publish");
  assert.deepEqual(chainFor(7, 7, table), ["npm"]);
  const linux = new Map([[9, linuxProcRow(9, "9 (node) S 1 9 9", "/usr/bin/node --token SECRET\0", undefined)]]);
  assert.equal(chainFor(9, 9, linux).join(" ").includes("SECRET"), false, "a title written over argv[0] on Linux must not leak either");
});

test("linuxProcRow keeps argument positions when argv[0] is empty", () => {
  // Started with an empty argv[0]: the first option must not become the program name.
  const withExe = new Map([[9, linuxProcRow(9, "9 (node) S 1 9 9", "\0--title=demo\0app.js\0", "/usr/bin/node")]]);
  assert.deepEqual(chainFor(9, 9, withExe), ["node app.js"]);
  const without = new Map([[9, linuxProcRow(9, "9 (node) S 1 9 9", "\0--title=demo\0app.js\0", undefined)]]);
  assert.deepEqual(chainFor(9, 9, without), ["(unknown)"]);
  // A rewritten title padded with NULs is one string, not many empty arguments.
  assert.deepEqual(linuxProcRow(3, "3 (nginx) S 1 3 3", "nginx: master process\0\0\0\0", undefined).args, []);
  assert.deepEqual(linuxProcRow(4, "4 (kthread) S 2 0 0", "", undefined), { pid: 4, ppid: 2, exe: "", args: [], exact: true });
});
