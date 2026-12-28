import { LinuxProcesses, readProcessTable, runTool, runToolChecked } from "../src/attribution.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { DirectWatcher, DirectionFilter, ProcessFamily, decodeProcAddress, isLoopback, parseLsofSockets, parseProcNetSockets } from "../src/direct.js";
import { parseNetstatSockets } from "../src/netstat.js";
import type { DirectEvent } from "../src/types.js";
import { linuxOnly, macOnly, NODE, startEchoServer, tempDir, unixOnly } from "./helpers.js";

test("parseLsofSockets separates listeners from connections and keeps both ends", () => {
  const output = [
    "p812", "f12", "n192.168.0.18:62275->1.1.1.1:443", "TST=ESTABLISHED", "TQR=0", "TQS=0",
    "f13", "n*:8080", "TST=LISTEN",
    "f14", "n[2001:db8::2]:50000->[2606:4700:0:0:0:0:0:1111]:443", "TST=ESTABLISHED",
    "f15", "n192.168.0.18:62276->9.9.9.9:443", "TST=SYN_SENT",
    "p900", "f5", "n127.0.0.1:50001->127.0.0.1:7000", "TST=ESTABLISHED",
    "f6", "n[::ffff:10.0.0.2]:5->[::ffff:203.0.113.9]:22", "TST=ESTABLISHED",
    "f7", "n[::1]:9090", "TST=LISTEN", "",
  ].join("\n");
  const table = parseLsofSockets(output);
  assert.deepEqual(table.listening, [
    { address: "*", port: 8080 },
    { address: "::1", port: 9090 },
  ]);
  assert.deepEqual(table.established, [
    { pid: 812, local: "192.168.0.18", localPort: 62275, remote: "1.1.1.1", port: 443 },
    { pid: 812, local: "2001:db8::2", localPort: 50000, remote: "2606:4700::1111", port: 443 },
    { pid: 900, local: "127.0.0.1", localPort: 50001, remote: "127.0.0.1", port: 7000 },
    { pid: 900, local: "10.0.0.2", localPort: 5, remote: "203.0.113.9", port: 22 },
  ]);
  // Output without state lines (the plain -Fpn form) still parses.
  assert.deepEqual(parseLsofSockets("p1\nn10.0.0.1:5000->9.9.9.9:53\nn*:80\n"), { listening: [{ address: "*", port: 80 }], established: [{ pid: 1, local: "10.0.0.1", localPort: 5000, remote: "9.9.9.9", port: 53 }] });
  assert.deepEqual(parseLsofSockets("p1\nnjunk\nn1.2.3.4:5->bad\nn1.2.3.4:5->9.9.9.9:0\nn1.2.3.4:5->9.9.9.9:1e3\n").established, []);
});

test("decodeProcAddress follows the machine's byte order, and IPv4-mapped addresses come out as IPv4", () => {
  assert.equal(decodeProcAddress("0100007F", true), "127.0.0.1");
  assert.equal(decodeProcAddress("01010101", true), "1.1.1.1");
  assert.equal(decodeProcAddress("0000000000000000FFFF00000100007F", true), "127.0.0.1");
  assert.equal(decodeProcAddress("00000000000000000000000001000000", true), "::1");
  assert.equal(decodeProcAddress("B80D0120000000000000000005000000", true), "2001:db8::5");
  // The same addresses as a big-endian kernel prints them.
  assert.equal(decodeProcAddress("7F000001", false), "127.0.0.1");
  assert.equal(decodeProcAddress("00000000000000000000FFFF7F000001", false), "127.0.0.1");
  assert.equal(decodeProcAddress("20010DB8000000000000000000000005", false), "2001:db8::5");
  assert.equal(decodeProcAddress("xyz"), undefined);
  assert.equal(isLoopback("127.0.0.53"), true);
  assert.equal(isLoopback("::1"), true);
  assert.equal(isLoopback("128.0.0.1"), false);
});

test("parseProcNetSockets lists listening ports and established connections by socket inode", () => {
  const text = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0",
    "   1: 1200A8C0:D2F4 01010101:01BB 01 00000000:00000000 00:00000000 00000000  1000        0 222 1 0 100 0 0 10 0",
    "   2: 1200A8C0:D2F5 08080808:0035 06 00000000:00000000 00:00000000 00000000  1000        0 0 1 0 100 0 0 10 0",
    "   3: 0000000000000000FFFF00001200A8C0:D2F6 0000000000000000FFFF000009090909:0016 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 100 0 0 10 0",
    "   4: 1200A8C0:1F90 1400A8C0:D6D9 01 00000000:00000000 00:00000000 00000000  1000        0 444 1 0 100 0 0 10 0",
    // The other side has closed and this one has not; this side has sent its last and still reads; not connected yet.
    "   5: 1200A8C0:D2F7 01010101:01BB 08 00000000:00000000 00:00000000 00000000  1000        0 555 1 0 100 0 0 10 0",
    "   6: 1200A8C0:D2F8 01010101:01BB 05 00000000:00000000 00:00000000 00000000  1000        0 666 1 0 100 0 0 10 0",
    "   7: 1200A8C0:D2F9 01010101:01BB 02 00000000:00000000 00:00000000 00000000  1000        0 777 1 0 100 0 0 10 0",
  ].join("\n");
  const table = parseProcNetSockets(text, 4, true);
  assert.deepEqual(table.listening, [{ family: 4, address: "127.0.0.1", port: 8080 }]);
  assert.deepEqual([...table.established], [
    ["222", { family: 4, id: "222", local: "192.168.0.18", localPort: 54004, remote: "1.1.1.1", port: 443 }],
    ["333", { family: 4, id: "333", local: "192.168.0.18", localPort: 54006, remote: "9.9.9.9", port: 22 }],
    ["444", { family: 4, id: "444", local: "192.168.0.18", localPort: 8080, remote: "192.168.0.20", port: 55001 }],
    ["555", { family: 4, id: "555", local: "192.168.0.18", localPort: 54007, remote: "1.1.1.1", port: 443 }],
    ["666", { family: 4, id: "666", local: "192.168.0.18", localPort: 54008, remote: "1.1.1.1", port: 443 }],
  ]);
  // The listener is on 127.0.0.1 only, so the connection on 192.168.0.18:8080 was not accepted by it.
  assert.equal(new DirectionFilter().outbound(table.listening, [...table.established.values()]).length, 5);
});

test("DirectWatcher finds a connection the wrapped process made on its own, and leaves proxied ones alone", async () => {
  const outside = await startEchoServer();
  const proxyStandIn = await startEchoServer();
  // One connection straight to "outside", one to the port that stands in for the proxy.
  const child = spawn(process.execPath, ["-e", `const net=require("net");for(const p of [${outside.port},${proxyStandIn.port}])net.connect(p,"127.0.0.1").on("error",()=>{});setTimeout(()=>{},10000)`], { stdio: "ignore" });
  const events: DirectEvent[] = [];
  const watcher = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => proxyStandIn.port, emit: (event) => events.push(event), now: () => 7, includeLoopback: true, intervalMs: 50 });
  try {
    assert.equal(watcher.supported, true);
    const deadline = Date.now() + 8000;
    while (events.length === 0 && Date.now() < deadline) {
      await watcher.sample();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // A second look must not report the same connection again.
    await watcher.sample();
    assert.deepEqual(events.map((e) => [e.type, e.remote, e.port, e.t, e.proc?.pid]), [["direct", "127.0.0.1", outside.port, 7, child.pid]]);
    assert.match(events[0]?.proc?.label ?? "", /^node/);

    // By default loopback is not egress and is not reported at all.
    const quiet: DirectEvent[] = [];
    const defaults = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => proxyStandIn.port, emit: (event) => quiet.push(event), now: () => 0 });
    await defaults.sample();
    assert.deepEqual(quiet, []);
  } finally {
    await watcher.stop();
    child.kill();
    await outside.close();
    await proxyStandIn.close();
  }
});

test("DirectWatcher looks at everything the command started, not only at the command", async () => {
  await readProcessTable(); // On Windows the first answer can take seconds, and earwig asks before it starts a command.
  const outside = await startEchoServer();
  const connect = `require("net").connect(${outside.port},"127.0.0.1").on("error",()=>{});setTimeout(()=>{},10000)`;
  // The shell stays, because something follows; its child holds the connection.
  const child = spawn("sh", ["-c", `'${process.execPath}' -e '${connect}'; true`], { stdio: "ignore", detached: true });
  const events: DirectEvent[] = [];
  const watcher = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
  try {
    for (let i = 0; i < 100 && events.length === 0; i++) {
      await watcher.sample();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // On Windows, the sh of Git starts another shell. On Fedora, Node.js is called node-24.
    assert.deepEqual(events.map((e) => [e.port, [e.proc?.chain[0], e.proc?.chain.at(-1)]]), [[outside.port, ["sh", NODE]]]);
    assert.notEqual(events[0]?.proc?.pid, child.pid);
  } finally {
    await watcher.stop();
    // The shell and what it started: a process group, or on Windows a tree.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    else process.kill(-(child.pid as number), "SIGKILL");
    await outside.close();
  }
});

test("DirectWatcher takes its first look early, however long it waits between looks", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  const watcher = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: () => {}, now: () => 0, intervalMs: 60_000 });
  watcher.start();
  for (let i = 0; i < 200 && watcher.looks === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(watcher.looks > 0);
  await watcher.stop();
  child.kill();
});

test("DirectWatcher reports nothing once stopped or when the command has no pid yet", async () => {
  const events: DirectEvent[] = [];
  const watcher = new DirectWatcher({ rootPid: () => undefined, proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, intervalMs: 10 });
  watcher.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  await watcher.stop();
  assert.deepEqual(events, []);
});

test("a connection the command accepted is not reported as one it made", async () => {
  // The child listens, and this test connects to it: from the child's side that is an inbound connection.
  const child = spawn(process.execPath, ["-e", `const net=require("net");const held=[];const s=net.createServer(c=>held.push(c)).listen(0,"127.0.0.1",()=>console.log(s.address().port));setTimeout(()=>{},10000)`], { stdio: ["ignore", "pipe", "ignore"] });
  const port = await new Promise<number>((resolve) => child.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
  const client = net.connect(port, "127.0.0.1");
  await new Promise((resolve) => client.once("connect", resolve));
  const events: DirectEvent[] = [];
  const watcher = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
  try {
    for (let i = 0; i < 5; i++) {
      await watcher.sample();
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.deepEqual(events, [], "the accepted connection must not appear as a direct outbound connection");
  } finally {
    await watcher.stop();
    client.destroy();
    child.kill();
  }
});

test("DirectWatcher: only earwig's own address and port count as proxied, attribution can be off, and a failed write is retried", async () => {
  const outside = await startEchoServer();
  const child = spawn(process.execPath, ["-e", `require("net").connect(${outside.port},"127.0.0.1").on("error",()=>{});setTimeout(()=>{},10000)`], { stdio: "ignore" });
  const events: DirectEvent[] = [];
  let failures = 1;
  const watcher = new DirectWatcher({
    rootPid: () => child.pid,
    proxyPort: () => 1,
    emit: (event) => {
      if (failures-- > 0) throw new Error("disk full");
      events.push(event);
    },
    now: () => 0,
    includeLoopback: true,
    attribution: false,
  });
  try {
    const deadline = Date.now() + 8000;
    while (events.length === 0 && Date.now() < deadline) {
      await watcher.sample().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(events.length, 1, "the event is written on a later pass after the first write failed");
    assert.equal(events[0]?.proc, undefined, "--no-attribution leaves the process out");
    const wanted = (watcher as unknown as { wanted(remote: string, port: number): boolean }).wanted.bind(watcher);
    assert.equal(wanted("127.0.0.1", 1), false, "earwig's own listener");
    assert.equal(wanted("127.0.0.2", 1), true, "another loopback address with the same port number is not earwig");
    assert.equal(wanted("::1", 1), true);
  } finally {
    await watcher.stop();
    child.kill();
    await outside.close();
  }
});

test("DirectionFilter: an accepted connection stays accepted after its listener closes", () => {
  const filter = new DirectionFilter();
  const first = parseLsofSockets(["p1", "f3", "n*:8080", "TST=LISTEN", "f4", "n10.0.0.1:8080->10.0.0.2:50001", "TST=ESTABLISHED", "f5", "n10.0.0.1:61000->203.0.113.5:443", "TST=ESTABLISHED"].join("\n"));
  assert.deepEqual(filter.outbound(first.listening, first.established).map((s) => s.remote), ["203.0.113.5"]);
  // Graceful shutdown: the listener is gone, the request it accepted is still being served.
  const second = parseLsofSockets(["p1", "f4", "n10.0.0.1:8080->10.0.0.2:50001", "TST=ESTABLISHED"].join("\n"));
  assert.deepEqual(filter.outbound(second.listening, second.established), []);
  // Once that connection has gone, the same four numbers on a later connection are judged afresh.
  assert.deepEqual(filter.outbound([], []), []);
  assert.equal(filter.outbound(second.listening, second.established).length, 1);
});

test("DirectionFilter: a listener only explains connections on the address it is bound to", () => {
  const table = parseLsofSockets(["p1", "f3", "n[::1]:50001", "TST=LISTEN", "f4", "n10.0.0.1:50001->203.0.113.5:443", "TST=ESTABLISHED", "f5", "n[::1]:50001->[::1]:40000", "TST=ESTABLISHED"].join("\n"));
  assert.deepEqual(new DirectionFilter().outbound(table.listening, table.established).map((s) => s.remote), ["203.0.113.5"]);
  const socket = { local: "10.0.0.1", localPort: 9000, remote: "10.0.0.9", port: 5 };
  const v6 = { local: "2001:db8::1", localPort: 9000, remote: "2001:db8::9", port: 5 };
  assert.equal(new DirectionFilter().outbound([{ family: 4, address: "0.0.0.0", port: 9000 }], [{ family: 4, ...socket }, { family: 6, ...v6 }]).length, 1, "an IPv4 listener accepts IPv4 sockets only");
  // A dual-stack listener hands an IPv4 client an IPv6 socket, so it explains IPv6 sockets with either kind of address...
  assert.equal(new DirectionFilter().outbound([{ family: 6, address: "::", port: 9000 }], [{ family: 6, ...socket }, { family: 6, ...v6 }]).length, 0);
  // ...and never an IPv4 socket, which is what an outbound IPv4 connection on the same port number would be.
  assert.equal(new DirectionFilter().outbound([{ family: 6, address: "::", port: 9000 }], [{ family: 4, ...socket }]).length, 1);
  assert.equal(new DirectionFilter().outbound([{ address: "*", port: 9001 }], [socket]).length, 1, "a different port explains nothing");
});

test("parseLsofSockets reads the kind of socket and the kernel's name for it (output captured on macOS)", () => {
  // A dual-stack listener on port 50660 with one IPv4 and one IPv6 client, all in one process.
  const output = "p50356|f12|tIPv6|d0xd635602221d39efe|n*:50660|TST=LISTEN|f13|tIPv4|d0x42e789c9b77b0348|n127.0.0.1:50661->127.0.0.1:50660|TST=ESTABLISHED|f14|tIPv6|d0x2fd1b9a05dfe4263|n[::1]:50662->[::1]:50660|TST=ESTABLISHED|f15|tIPv6|d0xcd0c64f0080e9d3|n127.0.0.1:50660->127.0.0.1:50661|TST=ESTABLISHED|f16|tIPv6|d0xcb4450d5d3bc3d7f|n[::1]:50660->[::1]:50662|TST=ESTABLISHED".split("|").join("\n");
  const table = parseLsofSockets(output);
  assert.deepEqual(table.listening, [{ family: 6, address: "*", port: 50660 }]);
  assert.deepEqual(table.established[0], { pid: 50356, family: 4, id: "0x42e789c9b77b0348", local: "127.0.0.1", localPort: 50661, remote: "127.0.0.1", port: 50660 });
  // The two client sockets were made; the two the listener handed out were accepted.
  assert.deepEqual(new DirectionFilter().outbound(table.listening, table.established).map((s) => `${s.local}:${s.localPort}`), ["127.0.0.1:50661", "::1:50662"]);
});

test("DirectionFilter: a new socket between the same two ends is judged afresh", () => {
  const ends = { family: 4 as const, local: "10.0.0.1", localPort: 50001, remote: "203.0.113.5", port: 443 };
  const filter = new DirectionFilter();
  assert.deepEqual(filter.outbound([{ family: 4, address: "10.0.0.1", port: 50001 }], [{ ...ends, id: "100" }]), []);
  // The accepted connection closed and an outbound one took the same four numbers before the next look.
  assert.equal(filter.outbound([], [{ ...ends, id: "101" }]).length, 1);
});

test("runToolChecked tells an empty answer from a failed look", async () => {
  const node = process.execPath;
  assert.equal(await runToolChecked(node, ["-e", "process.stdout.write('ok')"], 5000), "ok");
  // What lsof does when nothing matches: exit 1, nothing on stderr.
  assert.equal(await runToolChecked(node, ["-e", "process.exit(1)"], 5000), "");
  assert.equal(await runToolChecked(node, ["-e", "process.stdout.write('p1');process.exit(1)"], 5000), "p1");
  // Failures: a complaint on stderr, another exit code, a timeout, a missing tool.
  assert.equal(await runToolChecked(node, ["-e", "console.error('illegal process ID');process.exit(1)"], 5000), undefined);
  assert.equal(await runToolChecked(node, ["-e", "process.stdout.write('partial');process.exit(2)"], 5000), undefined);
  assert.equal(await runToolChecked(node, ["-e", "setTimeout(()=>{},5000)"], 150), undefined);
  assert.equal(await runToolChecked("/nonexistent/earwig-no-such-tool", [], 1000), undefined);
});

test("parseProcNetSockets marks tcp6 rows as IPv6 sockets, mapped addresses included", () => {
  const text = [
    "   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0",
    "   1: 0000000000000000FFFF00000100000A:1F90 0000000000000000FFFF00000900000A:D6D9 01 00000000:00000000 00:00000000 00000000  1000        0 555 1 0 100 0 0 10 0",
  ].join("\n");
  const v6 = parseProcNetSockets(text, 6, true);
  assert.deepEqual(v6.listening, [{ family: 6, address: "::", port: 8080 }]);
  assert.deepEqual([...v6.established.values()], [{ family: 6, id: "555", local: "10.0.0.1", localPort: 8080, remote: "10.0.0.9", port: 55001 }]);
  // The dual-stack listener accepted it. An IPv4 socket with the same numbers is another connection.
  assert.deepEqual(new DirectionFilter().outbound(v6.listening, [...v6.established.values()]), []);
  assert.equal(new DirectionFilter().outbound(v6.listening, [{ family: 4, id: "556", local: "10.0.0.1", localPort: 8080, remote: "10.0.0.9", port: 55001 }]).length, 1);
});

unixOnly("a tool that Ctrl-C ended along with the command is asked once more, and only once", async () => {
  const interrupted = (times: number, signal = "INT") => {
    const count = join(tempDir(), "count");
    return ["-c", `echo x >>'${count}'; [ $(wc -l <'${count}') -gt ${times} ] || kill -${signal} $$; echo answer`];
  };
  assert.equal(await runTool("sh", interrupted(1), 2000), "answer\n");
  assert.equal(await runToolChecked("sh", interrupted(1), 2000), "answer\n");
  assert.equal(await runToolChecked("sh", interrupted(1, "QUIT"), 2000), "answer\n");
  assert.equal(await runToolChecked("sh", interrupted(2), 2000), undefined);
});

test("runToolChecked: any output on stderr with exit 1 is a failed look", async () => {
  assert.equal(await runToolChecked(process.execPath, ["-e", "console.error();process.exitCode=1"], 5000), undefined);
});

test("a connection already seen is still reported when the watcher is stopped mid-pass", async () => {
  const outside = await startEchoServer();
  const child = spawn(process.execPath, ["-e", `require("net").connect(${outside.port},"127.0.0.1").on("error",()=>{});setTimeout(()=>{},10000)`], { stdio: "ignore" });
  const events: DirectEvent[] = [];
  const watcher = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
  try {
    // Wait until the child's connection exists, without letting the watcher report it yet.
    const probe = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: () => {}, now: () => 0, includeLoopback: true });
    let seen = 0;
    const counting = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: () => seen++, now: () => 0, includeLoopback: true });
    const deadline = Date.now() + 8000;
    while (seen === 0 && Date.now() < deadline) {
      await counting.sample();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await probe.stop();
    assert.equal(seen, 1, "the connection is there to be found");
    // A pass is started and stop() arrives while it is still running.
    const pass = watcher.sample();
    const stopped = watcher.stop();
    await Promise.all([pass, stopped]);
    assert.equal(events.length, 1, "what the pass found is reported even though stop() came first");
    assert.equal(events[0]?.port, outside.port);
  } finally {
    child.kill();
    await outside.close();
  }
});

test("a stopped watcher does not look again, and stop() waits for a pass that was asked for by hand", async () => {
  const outside = await startEchoServer();
  const child = spawn(process.execPath, ["-e", `require("net").connect(${outside.port},"127.0.0.1").on("error",()=>{});setTimeout(()=>{},10000)`], { stdio: "ignore" });
  const events: DirectEvent[] = [];
  const make = () => new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
  try {
    // Wait for the child's connection to exist.
    const deadline = Date.now() + 8000;
    while (events.length === 0 && Date.now() < deadline) {
      await make().sample();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(events.length > 0, "the connection is there to be found");
    events.length = 0;
    // stop() alone is awaited: the pass started just before it must have reported by then.
    const busy = make();
    void busy.sample();
    await busy.stop();
    assert.equal(events.length, 1, "stop() waited for the pass");
    // After stop, a new pass finds the same connection but must not report it.
    events.length = 0;
    const done = make();
    await done.stop();
    await done.sample();
    assert.deepEqual(events, []);
  } finally {
    child.kill();
    await outside.close();
  }
});

const NETSTAT_HEAD =
  "Active Internet connections (including servers)\n" +
  "Proto Recv-Q Send-Q  Local Address                                 Foreign Address                               (state)          rxbytes      txbytes  rhiwat  shiwat    pid   epid state  options           gencnt    flags   flags1 usecnt rtncnt fltrs\n";

test("parseNetstatSockets keeps what was made, open or just closed, and drops what was accepted (output captured on macOS 15)", () => {
  const output =
    NETSTAT_HEAD +
    [
      // A dual-stack listener with an IPv4 and an IPv6 client in the same process: two sockets made, two accepted.
      "tcp6       0      0  ::1.57866                                     ::1.57869                                     ESTABLISHED            0            0  407800  146808  61734      0 00102 00000104 00000000010305b5 00000081 01000800      2      0 000000",
      "tcp4       0      0  127.0.0.1.57866                               127.0.0.1.57868                               ESTABLISHED            0            0  408300  146988  61734      0 00102 00000104 00000000010305b3 00000081 01000800      2      0 000000",
      "tcp6       0      0  ::1.57869                                     ::1.57866                                     ESTABLISHED            0            0  407800  146808  61734      0 00102 00000100 00000000010305b2 00000081 04000800      2      0 000000",
      "tcp4       0      0  127.0.0.1.57868                               127.0.0.1.57866                               ESTABLISHED            0            0  408300  146988  61734      0 00102 00000100 00000000010305b1 00000081 04000900      2      0 000000",
      "tcp46      0      0  *.57866                                       *.*                                           LISTEN                 0            0  131072  131072  61734      0 00100 00000106 00000000010305af 00000001 00000800      1      0 000000",
      // Closed by a process that has ended; not answered yet; an accepted connection that has closed.
      "tcp4       0     55  192.168.0.18.53950                            104.20.23.154.443                             FIN_WAIT_1         10014          585  131072  131860  54298      0 0013b 00000008 000000000102c07e 00000081 04000900      1      0 000000",
      "tcp4       0      0  192.168.0.18.57871                            192.0.2.1.81                                  SYN_SENT               0            0  131072  131072  61752      0 00104 00000100 00000000010305c5 00000081 04000900      2      0 000000",
      "tcp4       0      0  127.0.0.1.52578                               127.0.0.1.52579                               TIME_WAIT            396          584  408192  146988  52613      0 02031 00000000 000000000102ad17 00000080 01000900      0      0 000000",
      "tcp6       0      0  fe80::1cb5:3541:ce69:edd9%en0.50349           fe80::87f:b235:cf9:232a%en0.52858             ESTABLISHED       163274        27162  131072  131376    594      0 00102 00000004 0000000000fd2e7c 00080083 04000800      2      0 000000",
    ].join("\n") +
    "\n";
  assert.deepEqual(parseNetstatSockets(output), [
    { pid: 61734, family: 6, id: "00000000010305b2", local: "::1", localPort: 57869, remote: "::1", port: 57866 },
    { pid: 61734, family: 4, id: "00000000010305b1", local: "127.0.0.1", localPort: 57868, remote: "127.0.0.1", port: 57866 },
    { pid: 54298, family: 4, id: "000000000102c07e", local: "192.168.0.18", localPort: 53950, remote: "104.20.23.154", port: 443 },
    { pid: 594, family: 6, id: "0000000000fd2e7c", local: "fe80::1cb5:3541:ce69:edd9", localPort: 50349, remote: "fe80::87f:b235:cf9:232a", port: 52858 },
  ]);
});

test("parseNetstatSockets reads the later layout, where the process is `name:pid`, and says when a layout is unknown", () => {
  // Written after print_socket_stats_data() in Apple's network_cmds-741; not captured.
  const later = (process: string) =>
    `tcp4       0      0  10.0.0.2.50001                                203.0.113.5.443                               TIME_WAIT            396          584  131072  131072 ${process} 02031 00000000 000000000102ad17 00000080 04000900      0      0 000000`;
  for (const process of ["            curl:812   ", "Some App 1:2 (x):812   ", "                :812   "]) {
    assert.deepEqual(parseNetstatSockets(`${NETSTAT_HEAD}${later(process)}\n`)?.map((s) => [s.pid, s.remote, s.port]), [[812, "203.0.113.5", 443]], process);
  }
  // macOS 12 and earlier print neither the flags nor the generation count.
  const old = "tcp4       0      0  10.0.0.2.50001     203.0.113.5.443    ESTABLISHED 131072 131072    812      0 0x0102 0x00000104\n";
  assert.equal(parseNetstatSockets(old), undefined);
  assert.equal(parseNetstatSockets(NETSTAT_HEAD + old), undefined, "the heading alone does not make the rows readable");
  assert.equal(parseNetstatSockets(""), undefined, "no answer is not the same as no connections");
  // An address that was cut off costs that row only; no connection at all is an answer.
  const cut = later("            curl:812   ").replace("203.0.113.5.443 ", "2001:db8:1:2:3:4");
  assert.deepEqual(parseNetstatSockets(`${NETSTAT_HEAD}${cut}\n${later("             ssh:900   ")}\n`)?.map((s) => s.pid), [900]);
  assert.deepEqual(parseNetstatSockets(NETSTAT_HEAD), []);
});

test("ProcessFamily remembers members that have ended, and their children, but not for ever", () => {
  let now = 0;
  const family = new ProcessFamily(() => now);
  const table = (...rows: [pid: number, ppid: number, exe: string][]) => new Map(rows.map(([pid, ppid, exe]) => [pid, { pid, ppid, exe, args: [] }]));
  assert.equal(family.needsUpdate([], [100]), true, "nothing has been read yet");
  const first = table([1, 0, "launchd"], [50, 1, "browser"], [99, 1, "earwig"], [100, 99, "sh"], [101, 100, "agent"], [102, 101, "curl"]);
  assert.deepEqual([family.update(first, [100], 99), family.update(first, [100], 99)], [true, false], "says whether there is somebody new");
  assert.deepEqual([50, 99, 100, 101, 102].map((pid) => family.has(pid, [100])), [false, false, true, true, true]);
  assert.equal(family.needsUpdate([50, 101], [100]), false, "both are placed already");
  assert.equal(family.needsUpdate([103], [100]), true, "an unknown process is worth a look");

  // The shell and curl have ended. What the agent starts now belongs to the command all the same.
  now = 500;
  family.update(table([1, 0, "launchd"], [50, 1, "browser"], [99, 1, "earwig"], [101, 1, "agent"], [104, 101, "git"]), [100], 99, [103]);
  assert.deepEqual([102, 104, 103].map((pid) => family.has(pid, [100])), [true, true, false]);
  assert.equal(family.rows.get(102)?.exe, "curl", "its name is kept");
  assert.equal(family.needsUpdate([103], [100]), false, "it had ended before it could be placed, and asking again does not help");
  assert.equal(family.needsUpdate([], [100]), false);
  now += ProcessFamily.REFRESH_MS;
  assert.equal(family.needsUpdate([], [100]), true);

  // Long after, the same number can be somebody else's process.
  now = 500 + ProcessFamily.FORGET_MS;
  family.update(table([1, 0, "launchd"], [102, 1, "other"]), [100], 99);
  assert.equal(family.has(102, [100]), false);
  assert.equal(family.has(100, [100]), true, "the command itself is never forgotten");
  assert.deepEqual([family.needsUpdate([50], [100]), family.has(50, [100])], [true, false]);
  family.update(table([50, 1, "browser"], [51, 50, "helper"]), [100], 99);
  family.rooted(50);
  assert.equal(family.needsUpdate([51], [100, 50]), true, "a stranger can belong to a new root");
  family.update(table([50, 1, "browser"], [51, 50, "helper"]), [100, 50], 99);
  assert.equal(family.has(51, [100, 50]), true);
});

test("a session that has ended is not looked at any more, but what it has left running is", async () => {
  const outside = await startEchoServer();
  const cue = join(tempDir(), "cue");
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(done(), "it did not happen in 15 seconds");
  };
  // The session starts a server that connects to something when the session is long gone.
  const server = `const timer = setInterval(() => { if (!require("fs").existsSync(${JSON.stringify(cue)})) return; clearInterval(timer); require("net").connect(${outside.port}, "127.0.0.1").on("close", () => process.exit()).on("error", () => {}); }, 50); setTimeout(() => process.exit(), 30000)`;
  const child = spawn(process.execPath, ["-e", `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(server)}], { stdio: "ignore", detached: true, windowsHide: true }); setTimeout(() => {}, 30000)`], { stdio: "ignore" });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const events: DirectEvent[] = [];
  const watcher = new DirectWatcher({ rootPid: () => undefined, proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true, intervalMs: 100 });
  try {
    await watcher.sample();
    assert.equal(watcher.looks, 0, "nobody has joined");
    watcher.join(child.pid as number);
    watcher.start();
    await until(() => watcher.members.length === 2);
    child.kill();
    await ended;
    await new Promise((resolve) => setTimeout(resolve, ProcessFamily.REFRESH_MS + 300));
    writeFileSync(cue, "");
    await until(() => events.length > 0);
    assert.deepEqual(events.map(({ port }) => port), [outside.port], JSON.stringify(events));
    await outside.close();
    // Now nobody is left, whose numbers will be somebody else's one day.
    const looked = async () => {
      const before = watcher.looks;
      await watcher.sample();
      return watcher.looks > before;
    };
    for (let i = 0; i < 100 && (await looked()); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await looked(), false);
    watcher.join(process.pid);
    assert.equal(await looked(), true, "the next one that comes is looked at");
  } finally {
    child.kill();
    writeFileSync(cue, "");
    await Promise.all([watcher.stop(), outside.close()]);
  }
});

/** Runs `script` in Node under a watcher that is started and finished as a session does it. */
async function watched(script: string, options: { env?: NodeJS.ProcessEnv } = {}): Promise<{ events: DirectEvent[]; watcher: DirectWatcher }> {
  const events: DirectEvent[] = [];
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore", ...options });
  const watcher = new DirectWatcher({ rootPid: () => child.pid, rootLabel: "node", proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
  watcher.start();
  await new Promise((resolve) => child.once("exit", resolve));
  await watcher.finish();
  return { events, watcher };
}

test("a connection that was open for a third of a second is found", async () => {
  const outside = await startEchoServer();
  try {
    const { events } = await watched(`const s=require("net").connect(${outside.port},"127.0.0.1",()=>setTimeout(()=>s.destroy(),350))`);
    assert.deepEqual(events.map((e) => [e.port, e.proc?.label.split(" ")[0]]), [[outside.port, NODE]]);
  } finally {
    await outside.close();
  }
});

macOnly("on macOS a connection is found after its process has ended, and one the process accepted is still not taken for it", async () => {
  const outside = await startEchoServer();
  const events: DirectEvent[] = [];
  try {
    // The process makes one connection and accepts another, and is the first to close both, so the system lists both
    // for a while. The listener is gone by then, so it cannot tell which is which.
    const script = `const net=require("net");
      const server=net.createServer((c)=>{c.on("error",()=>{});c.end("bye");server.close()}).listen(0,"127.0.0.1",()=>{
        net.connect(server.address().port,"127.0.0.1").resume();
        const s=net.connect(${outside.port},"127.0.0.1",()=>s.end());s.resume()})`;
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    await new Promise((resolve) => child.once("exit", resolve));
    // Only now does anybody look: the process is gone, and nothing about it was known before.
    const watcher = new DirectWatcher({ rootPid: () => child.pid, rootLabel: "server.js", proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
    await watcher.sample();
    await watcher.stop();
    const listed = (await runTool("netstat", ["-anvl", "-p", "tcp"], 3000)).split("\n").filter((line) => line.includes("TIME_WAIT") && new RegExp(`[ :]${child.pid} `).test(line));
    assert.equal(listed.length, 2, "both are still listed for this process");
    assert.deepEqual(events.map((e) => e.port), [outside.port]);
    assert.deepEqual(events[0]?.proc, { pid: child.pid, label: "server.js", chain: ["server.js"] });
  } finally {
    await outside.close();
  }
});

linuxOnly("LinuxProcesses: a process whose parent has ended is read again, and one that has ended is dropped", async () => {
  const processes = new LinuxProcesses();
  const child = spawn("sh", ["-c", "sleep 20 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });
  const orphan = Number(await new Promise((resolve) => child.stdout.once("data", resolve)));
  try {
    await processes.refresh();
    assert.equal(processes.rows.get(orphan)?.ppid, child.pid);
    const born = processes.rows.get(orphan)?.born;
    assert.ok(born);
    const own = processes.rows.get(process.pid);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    await processes.refresh();
    assert.equal(processes.rows.has(child.pid as number), false);
    assert.notEqual(processes.rows.get(orphan)?.ppid, child.pid);
    assert.equal(processes.rows.get(orphan)?.born, born);
    assert.equal(processes.rows.get(process.pid), own, "everybody else is read once");
  } finally {
    process.kill(orphan);
  }
});

linuxOnly("LinuxProcesses: a process that has become another program has its new name once it is read again", async () => {
  const processes = new LinuxProcesses();
  const child = spawn("sh", ["-c", "read line; exec sleep 20"], { stdio: ["pipe", "ignore", "ignore"] });
  const pid = child.pid as number;
  const name = () => processes.rows.get(pid)?.exe;
  try {
    await processes.refresh();
    const born = processes.rows.get(pid)?.born;
    assert.equal(name(), "sh");
    child.stdin.write("\n");
    for (let i = 0; i < 200 && !readFileSync(`/proc/${pid}/cmdline`, "latin1").startsWith("sleep"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await processes.refresh();
    assert.equal(name(), "sh", "not read at every look");
    const own = processes.rows.get(process.pid);
    await processes.readAgain([pid]);
    assert.equal(name(), "sleep");
    assert.equal(processes.rows.get(pid)?.born, born);
    assert.notEqual(processes.rows.get(process.pid), own, "those above it are read as well");
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    await processes.readAgain([pid]);
    assert.equal(name(), "sleep", "its name can still be told");
    await processes.refresh();
    assert.equal(name(), undefined);
  } finally {
    child.kill("SIGKILL");
  }
});

linuxOnly("a look that could not read the list of connections counts as a failed one", async () => {
  const watcher = new DirectWatcher({ rootPid: () => process.pid, rootLabel: "node", proxyPort: () => 1, emit: () => {}, now: () => 0, netDir: "/nonexistent" });
  watcher.start();
  for (let i = 0; i < 200 && watcher.looksFailed < 2; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  await watcher.stop();
  assert.ok(watcher.looksFailed >= 2);
  assert.equal(watcher.looks, 0);
});

linuxOnly("a connection of somebody else is no news, until it is handed to the command; an orphan of the command still belongs to it", async () => {
  const [kept, handed, made, orphans] = [await startEchoServer(), await startEchoServer(), await startEchoServer(), await startEchoServer()];
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const dial = async (port: number) => {
    const socket = net.connect(port, "127.0.0.1").on("error", () => {});
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    return socket;
  };
  const events: DirectEvent[] = [];
  const ports = () => events.map((event) => event.port).sort();
  const [mine, passing] = [await dial(kept.port), await dial(handed.port)];
  // `connect` runs in a grandchild, which connects when its parent has ended.
  const connect = `const parent = Number(process.argv[1]); const timer = setInterval(() => { if (process.ppid === parent) return; clearInterval(timer); require("net").connect(${orphans.port}, "127.0.0.1"); }, 50); setTimeout(() => process.exit(), 30000)`;
  const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(connect)}, String(process.pid)], { stdio: "ignore" }); setTimeout(() => {}, 30000)`;
  const script = `const held = []; const between = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(parent)}], { stdio: "ignore" }); process.on("message", (what, socket) => { held.push(socket ?? require("net").connect(${made.port}, "127.0.0.1")); between.kill(); })`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const watcher = new DirectWatcher({ rootPid: () => child.pid, rootLabel: "node", proxyPort: () => 1, emit: (event) => events.push(event), now: () => 0, includeLoopback: true });
  try {
    watcher.start();
    await until(() => watcher.looks > 2 && watcher.members.length === 3);
    assert.deepEqual([ports(), watcher.members.length], [[], 3]);
    child.send("yours", passing);
    child.send("connect");
    await until(() => events.length === 3);
    assert.deepEqual(ports(), [handed.port, made.port, orphans.port].sort());
    const looks = watcher.looks;
    await until(() => watcher.looks > looks + 2);
    assert.equal(events.length, 3, "none is reported twice");
    assert.equal(watcher.looksFailed, 0);
  } finally {
    child.kill();
    await watcher.stop();
    for (const { pid } of watcher.members) {
      try {
        process.kill(pid);
      } catch {
        // It has ended.
      }
    }
    mine.destroy();
    await Promise.all([kept, handed, made, orphans].map((server) => server.close()));
  }
});

macOnly("where netstat is of no use, lsof answers", async () => {
  const outside = await startEchoServer();
  const before = process.env.PATH;
  const bin = tempDir();
  writeFileSync(join(bin, "netstat"), "#!/bin/sh\necho 'tcp4 0 0 10.0.0.2.50001 203.0.113.5.443 ESTABLISHED 131072 131072 812 0'\n", { mode: 0o755 });
  try {
    process.env.PATH = `${bin}${delimiter}${before}`;
    const { events, watcher } = await watched(`require("net").connect(${outside.port},"127.0.0.1");setTimeout(()=>process.exit(),1500)`, { env: { ...process.env, PATH: before } });
    assert.deepEqual(events.map((e) => e.port), [outside.port]);
    assert.ok(watcher.looks > 0);
  } finally {
    process.env.PATH = before;
    await outside.close();
  }
});

macOnly("the last look waits for the one under way, and none follows it", async () => {
  const bin = tempDir();
  const log = join(bin, "log");
  writeFileSync(join(bin, "netstat"), `#!/bin/sh\necho start >>'${log}'\nsleep 0.3\n/usr/sbin/netstat "$@"\necho end >>'${log}'\n`, { mode: 0o755 });
  const before = process.env.PATH;
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
  const watcher = new DirectWatcher({ rootPid: () => child.pid, proxyPort: () => 1, emit: () => {}, now: () => 0 });
  try {
    process.env.PATH = `${bin}${delimiter}${before}`;
    watcher.start();
    while (!existsSync(log)) await new Promise((resolve) => setTimeout(resolve, 10));
    await watcher.finish();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["start", "end", "start", "end"]);
  } finally {
    process.env.PATH = before;
    child.kill();
  }
});
