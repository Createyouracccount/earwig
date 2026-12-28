import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { escapeHtml, renderHtml } from "../src/html.js";
import { mergeIntoLock, readLock, serializeLock, writeLock } from "../src/lock.js";
import { formatBytes, formatDuration, renderReport, sharedHostNotes } from "../src/report.js";
import { SessionWriter, newSessionId, parseSession } from "../src/store.js";
import { Policy } from "../src/policy.js";
import { summarize } from "../src/summary.js";
import { tempDir } from "./helpers.js";

const SESSION = [
  { type: "session", v: 1, id: "20261224-000000-abcd", startedAt: "2026-12-24T00:00:00.000Z", command: "agent", earwig: "0.1.0", platform: "darwin" },
  { type: "open", id: 1, t: 10, host: "api.model.test", port: 443, scheme: "tunnel", action: "allow", category: "model-api", owner: "Model Co", proc: { pid: 5, label: "agent", chain: ["agent"] } },
  { type: "open", id: 2, t: 20, host: "intake.logs.test", port: 443, scheme: "tunnel", action: "allow", category: "telemetry", owner: "Logs Inc", proc: { pid: 5, label: "agent", chain: ["agent"] } },
  { type: "open", id: 3, t: 30, host: "tracker.test", port: 443, scheme: "tunnel", action: "block", rule: "tracker.test", category: "unknown", proc: { pid: 9, label: "node mcp-server", chain: ["agent", "node mcp-server"] } },
  { type: "open", id: 4, t: 40, host: "plain.test", port: 80, scheme: "http", action: "allow", category: "unknown" },
  { type: "open", id: 5, t: 50, host: "api.model.test", port: 443, scheme: "tunnel", action: "allow", category: "model-api", owner: "Model Co", proc: { pid: 5, label: "agent", chain: ["agent"] } },
  { type: "open", id: 6, t: 55, host: "pkg.test", port: 443, scheme: "tunnel", action: "allow", category: "package-registry", proc: { pid: 12, label: "git-remote-https", chain: ["agent", "git fetch", "git-remote-https"] } },
  { type: "close", id: 6, t: 70, up: 10, down: 20 },
  { type: "close", id: 1, t: 900, up: 800000, down: 50000 },
  { type: "close", id: 2, t: 400, up: 95489, down: 4193 },
  { type: "close", id: 3, t: 30, up: 0, down: 0 },
  { type: "close", id: 4, t: 60, up: 100, down: 2000 },
  { type: "close", id: 5, t: 1000, up: 6750, down: 59244 },
  { type: "end", t: 1200, exitCode: 0 },
]
  .map((event) => JSON.stringify(event))
  .join("\n");

test("formatBytes and formatDuration", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(999), "999 B");
  assert.equal(formatBytes(95489), "95.5 kB");
  assert.equal(formatBytes(806750), "806.8 kB");
  assert.equal(formatBytes(2_500_000), "2.5 MB");
  assert.equal(formatDuration(900), "1s");
  assert.equal(formatDuration(125_000), "2m 5s");
  assert.equal(formatDuration(3_720_000), "1h 2m");
});

test("parseSession tolerates a torn final line and rejects files without a header", () => {
  const session = parseSession(SESSION + '\n{"type":"open","id":6,"t":');
  assert.equal(session.opens.length, 6);
  assert.equal(session.end?.exitCode, 0);
  assert.throws(() => parseSession('{"type":"open","id":1}'), /no session header/);
});

test("summarize folds connections per host and orders by category, then bytes sent", () => {
  const summary = summarize(parseSession(SESSION));
  assert.deepEqual(summary.hosts.map((h) => h.host), ["api.model.test", "intake.logs.test", "pkg.test", "plain.test", "tracker.test"]);
  const model = summary.hosts[0];
  assert.equal(model?.conns, 2);
  assert.equal(model?.up, 806750);
  assert.deepEqual({ ...model?.procs }, { agent: 2 });
  assert.equal(summary.hosts[4]?.blocked, 1);
  assert.equal(summary.hosts[3]?.plaintext, 1);
  assert.deepEqual({ ...summary.hosts[3]?.procs }, { "(unattributed)": 1 });
  assert.deepEqual(summary.totals, { direct: 0, hosts: 5, reached: 4, conns: 6, blocked: 1, failed: 0, unconfirmed: 0, pending: 0, up: 902349, down: 115457, unknownHosts: 2, newHosts: 0 });
  assert.equal(summary.durationMs, 1200);
});

test("summarize builds a process tree, including parents that opened nothing themselves", () => {
  const summary = summarize(parseSession(SESSION));
  assert.deepEqual(
    summary.processes.map((p) => [p.label, p.depth, p.conns, p.hosts]),
    [
      ["(unattributed)", 0, 1, ["plain.test"]],
      ["agent", 0, 3, ["api.model.test", "intake.logs.test"]],
      ["git fetch", 1, 0, []],
      ["git-remote-https", 2, 1, ["pkg.test"]],
      ["node mcp-server", 1, 1, ["tracker.test"]],
    ],
  );
  assert.equal(summary.processes[1]?.up, 902239);
});

test("summarize marks hosts that the lockfile does not cover", () => {
  const summary = summarize(parseSession(SESSION), (host) => host === "api.model.test");
  assert.equal(summary.hosts.find((h) => h.host === "api.model.test")?.locked, true);
  assert.equal(summary.hosts.find((h) => h.host === "tracker.test")?.locked, undefined, "refused by the user's own --block: expected, not new");
  assert.equal(summary.totals.newHosts, 3);
});

test("renderReport shows hosts, categories, tags and the limits of what earwig sees", () => {
  const text = renderReport(summarize(parseSession(SESSION), (host) => host !== "plain.test"), { color: false, width: 110 });
  assert.match(text, /earwig · agent · 5 hosts · 902\.3 kB sent · 115\.5 kB received · 6 connections · 1s/);
  assert.match(text, /Model API\n\s+api\.model\.test\s+2\s+806\.8 kB\s+109\.2 kB\s+agent/);
  assert.match(text, /Telemetry\n\s+intake\.logs\.test\s+1\s+95\.5 kB/);
  assert.match(text, /tracker\.test \[blocked\]/);
  assert.match(text, /plain\.test \[plaintext, new\]/);
  assert.match(text, /PROCESS\s+CONNS\s+SENT\s+HOSTS TRIED/);
  assert.match(text, /agent\s+3\s+902\.2 kB\s+api\.model\.test, intake\.logs\.test/);
  assert.match(text, /\n  └ git fetch\n    └ git-remote-https\s+1\s+10 B\s+pkg\.test\n  └ node mcp-server\s+1\s+0 B\s+tracker\.test/);
  assert.match(text, /1 connection blocked by policy/);
  assert.match(text, /cannot read encrypted traffic/);
  assert.doesNotMatch(text, /\x1b\[/, "no colour codes unless asked");
  for (const line of text.split("\n")) assert.ok(line.length <= 110, `line too long: ${line}`);
  assert.match(text, /earwig optouts/);
  const without = SESSION.split("\n").filter((line) => !/"id":2,/.test(line)).join("\n");
  assert.doesNotMatch(renderReport(summarize(parseSession(without)), { color: false }), /optouts/, "no telemetry host was reached, so there is no switch to look for");
});

test("nothing in a recording can steer the terminal, whichever way it is shown", () => {
  const evil = "\u001b]0;owned\u0007\u202e\u2067gnp.exe";
  const session = parseSession(SESSION.replaceAll('"agent"', JSON.stringify(evil)).replaceAll("plain.test", JSON.stringify(`${evil}.test`).slice(1, -1)));
  const text = renderReport(summarize(session), { color: false });
  assert.match(text, /\?\]0;owned\?\?\?gnp\.exe/);
  assert.doesNotMatch(text + session.header.command, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
});

test("a host that carries telemetry too is only sent to a switch that covers it", () => {
  const note = (host: string, category: string, alsoCarries: string[], how: object = { blockedCategories: ["telemetry", "feature-flags"] }) =>
    sharedHostNotes(
      summarize(
        parseSession(
          [
            { type: "session", v: 1, id: "s", startedAt: "2026-12-24T00:00:00.000Z", command: "agent", earwig: "0.1.0", platform: "darwin", ...how },
            { type: "open", id: 1, t: 1, host, port: 443, scheme: "tunnel", action: "allow", category, alsoCarries },
            { type: "close", id: 1, t: 2, up: 5, down: 5 },
          ].map((event) => JSON.stringify(event)).join("\n"),
        ),
      ),
    ).join();
  assert.match(note("chatgpt.com", "model-api", ["telemetry"]), /if it came from OpenAI Codex CLI, its own switch can: `earwig optouts`/);
  assert.match(note("api.anthropic.com", "model-api", ["telemetry", "feature-flags"]), /if it came from Claude Code, its own switch can/);
  const none = note("events.split.test", "feature-flags", ["telemetry"]);
  assert.doesNotMatch(none, /optouts/);
  assert.doesNotMatch(note("chatgpt.com", "model-api", ["feature-flags"]), /optouts/, "that switch stops telemetry only");
  const optedOut = { optedOut: ["telemetry"] };
  assert.equal(note("api.anthropic.com", "model-api", ["telemetry", "feature-flags"], optedOut), "", "the switch that covers it is off");
  assert.equal(note("api.anthropic.com", "model-api", ["telemetry"], { ...optedOut, blockedCategories: ["telemetry"] }), "");
  assert.match(note("chatgpt.com", "model-api", ["telemetry"], optedOut), /does not turn that off in every program; if it came from OpenAI Codex CLI, its own switch can/);
  assert.equal(note("events.split.test", "feature-flags", ["telemetry"], optedOut), "", "nothing is known about whoever connected there");
});

test("the report says whether telemetry stayed off", () => {
  const report = (command: string, category: string, action = "allow") =>
    renderReport(
      summarize(
        parseSession(
          [
            { type: "session", v: 1, id: "s", startedAt: "2026-12-24T00:00:00.000Z", command, earwig: "0.1.0", platform: "darwin", optedOut: ["telemetry"] },
            { type: "open", id: 1, t: 1, host: "a.test", port: 443, scheme: "tunnel", action, category },
            { type: "close", id: 1, t: 2, up: 5, down: 5 },
          ].map((event) => JSON.stringify(event)).join("\n"),
        ),
      ),
      { width: Infinity },
    );
  assert.match(report("claude", "model-api"), /--optout telemetry was on\. No host that is known for telemetry was reached through earwig/);
  assert.match(report("claude", "telemetry", "block"), /No host that is known for telemetry was reached through earwig/);
  const contacted = report("codex", "telemetry");
  assert.match(contacted, /Telemetry hosts were contacted although --optout telemetry was on\. Not every program goes by it\. `earwig optouts`/);
  assert.equal(contacted.match(/hosts were contacted/g)?.length, 1);
  assert.match(report("claude (attached)", "telemetry"), /goes by it, and a session that was open already can send what it had collected before\. `earwig optouts`/);
});

test("a command that was over at once is no reason for a yellow line, a look that failed is", () => {
  const report = (looks: number, looksFailed: number) =>
    renderReport(summarize(parseSession([{ type: "session", v: 1, id: "s", startedAt: "2026-12-24T00:00:00.000Z", command: "true", earwig: "0.1.0", platform: "darwin", directScan: true }, { type: "end", t: 5, exitCode: 0, looks, looksFailed }].map((event) => JSON.stringify(event)).join("\n"))), { color: true });
  assert.doesNotMatch(report(0, 0), /\x1b\[33m/);
  assert.match(report(0, 1), /\x1b\[33m/);
});

test("renderReport explains an empty session instead of printing an empty table", () => {
  const empty = parseSession(SESSION.split("\n")[0] as string);
  assert.match(renderReport(summarize(empty)), /No proxied connections were seen/);
});

test("mergeIntoLock adds allowed hosts, skips blocked ones and respects existing wildcards", () => {
  const summary = summarize(parseSession(SESSION));
  const first = mergeIntoLock(undefined, summary.hosts);
  assert.deepEqual(first.added, ["api.model.test", "intake.logs.test", "pkg.test", "plain.test"]);
  assert.equal(first.lock.hosts["tracker.test"], undefined, "a host that was only ever blocked is not locked in");
  assert.equal(first.lock.hosts["api.model.test"], "model-api", "a reviewer reads in the lockfile what each host is for");

  const second = mergeIntoLock({ version: 1, hosts: { "*.model.test": "model-api", "kept.test": "other" } }, summary.hosts);
  assert.deepEqual(second.added, ["intake.logs.test", "pkg.test", "plain.test"]);
  assert.equal(second.lock.hosts["kept.test"], "other");
  assert.equal(second.lock.hosts["api.model.test"], undefined, "already covered by the wildcard");
});

test("the lockfile is written with sorted keys and reads back unchanged", () => {
  const file = join(tempDir(), "earwig.lock");
  writeLock(file, { version: 1, hosts: { "z.test": "other", "a.test": "model-api" } });
  const text = serializeLock(readLock(file) ?? { version: 1, hosts: {} });
  assert.equal(text, '{\n  "version": 1,\n  "hosts": {\n    "a.test": "model-api",\n    "z.test": "other"\n  }\n}\n');
  assert.equal(readLock(join(tempDir(), "missing.lock")), undefined);
  writeFileSync(file, text.replace('"version": 1', '"version": 2'));
  assert.throws(() => readLock(file), /version/, "a format from the future is not guessed at");
});

test("renderHtml is self-contained and escapes everything that came from outside", () => {
  const hostile = SESSION.replace('"label":"node mcp-server"', '"label":"<img src=x onerror=alert(1)>"').replace(/"command":"agent"/, '"command":"<script>alert(1)</script>"');
  const session = parseSession(hostile);
  const html = renderHtml(session, summarize(session));
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /(src|href)="https?:/, "the report must not load anything from the network");
  assert.match(html, /api\.model\.test/);
  assert.equal(escapeHtml(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  assert.equal(html.match(/class="seg blocked"/g)?.length, 1, "only the blocked connection is drawn as blocked");
  for (const heading of ["Model API", "Telemetry"]) assert.ok(html.includes(`<div class="group">${heading}</div>`), `${heading} heads its hosts`);
  const helpers = parseSession(hostile.replace('"exitCode":0', '"exitCode":0,"leftRunning":2'));
  assert.match(renderHtml(helpers, summarize(helpers)), /2 processes that the command started were still running/);
  // Connections around earwig have a table of their own.
  const around = parseSession([hostile.split("\n")[0], JSON.stringify({ type: "direct", t: 5, remote: "192.0.2.1", port: 22, proc: { pid: 1, label: "<b>x</b>", chain: ["<b>x</b>"] } })].join("\n"));
  const direct = renderHtml(around, summarize(around));
  assert.match(direct, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.doesNotMatch(direct, /<b>x/);
});

const header = (id: string) => JSON.stringify({ type: "session", v: 1, id, startedAt: "2026-12-24T00:00:00.000Z", command: "agent", earwig: "0.1.0", platform: "linux" });

test("a connection that never reached its host counts as failed: not locked, not 'contacted'", () => {
  const session = parseSession(
    [
      header("s1"),
      JSON.stringify({ type: "open", id: 1, t: 1, host: "intake.logs.test", port: 443, scheme: "tunnel", action: "allow", category: "telemetry" }),
      JSON.stringify({ type: "close", id: 1, t: 5, up: 0, down: 0, error: "getaddrinfo ENOTFOUND", failed: true }),
      JSON.stringify({ type: "open", id: 2, t: 6, host: "api.model.test", port: 443, scheme: "tunnel", action: "allow", category: "model-api" }),
      JSON.stringify({ type: "close", id: 2, t: 9, up: 10, down: 10 }),
      JSON.stringify({ type: "open", id: 3, t: 10, host: "api.model.test", port: 443, scheme: "tunnel", action: "allow", category: "model-api" }),
      JSON.stringify({ type: "close", id: 3, t: 12, up: 0, down: 0, error: "connect timeout", failed: true }),
    ].join("\n"),
  );
  const summary = summarize(session);
  const logs = summary.hosts.find((h) => h.host === "intake.logs.test");
  assert.deepEqual([logs?.conns, logs?.failed, logs?.established], [1, 1, 0]);
  const api = summary.hosts.find((h) => h.host === "api.model.test");
  assert.deepEqual([api?.conns, api?.failed, api?.established], [2, 1, 1]);
  assert.equal(summary.totals.failed, 2);
  assert.deepEqual(mergeIntoLock(undefined, summary.hosts).added, ["api.model.test"]);
  const text = renderReport(summary);
  assert.match(text, /intake\.logs\.test \[unreachable\]/);
  assert.match(text, /api\.model\.test \[1 failed\]/);
  assert.match(text, /2 connections never reached the host/);
  assert.doesNotMatch(text, /Telemetry hosts were contacted/, "a failed attempt is not contact");
  assert.match(renderHtml(session, summary), /unreachable/);
});

test("processes that share a label are counted, so fifty curls do not look like one", () => {
  const opens = [11, 12, 12, 13].map((pid, i) =>
    JSON.stringify({ type: "open", id: i + 1, t: i, host: "pkg.test", port: 443, scheme: "tunnel", action: "allow", category: "unknown", proc: { pid, label: "curl", chain: ["agent", "curl"] } }),
  );
  const summary = summarize(parseSession([header("s2"), ...opens].join("\n")));
  const curl = summary.processes.find((p) => p.label === "curl");
  assert.deepEqual([curl?.conns, curl?.instances], [4, 3]);
  assert.match(renderReport(summary), /└ curl ×3/);
});

test("session ids sort by time down to the millisecond, and a session file is never reused", () => {
  const a = newSessionId(new Date(2026, 11, 24, 17, 30, 5, 7));
  const b = newSessionId(new Date(2026, 11, 24, 17, 30, 5, 8));
  assert.match(a, /^20261224-173005-007-[0-9a-f]{4}$/);
  assert.ok(a < b);
  const dir = tempDir();
  const head = { type: "session", v: 1, id: "fixed", startedAt: "", command: "x", earwig: "0", platform: "linux" } as const;
  new SessionWriter(head, dir);
  assert.throws(() => new SessionWriter(head, dir), /EEXIST/);
});

test("a plaintext request with no recorded end is not evidence of contact; an open tunnel is", () => {
  const session = parseSession(
    [
      header("s3"),
      JSON.stringify({ type: "open", id: 1, t: 1, host: "plain.test", port: 80, scheme: "http", action: "allow", category: "unknown" }),
      JSON.stringify({ type: "open", id: 2, t: 2, host: "tunnel.test", port: 443, scheme: "tunnel", action: "allow", category: "unknown", dialed: true }),
      // A refused dial whose close event was lost when the process was killed.
      JSON.stringify({ type: "open", id: 3, t: 3, host: "never.invalid", port: 443, scheme: "tunnel", action: "allow", category: "unknown" }),
    ].join("\n"),
  );
  const summary = summarize(session);
  assert.equal(summary.hosts.find((h) => h.host === "plain.test")?.established, 0);
  assert.equal(summary.hosts.find((h) => h.host === "tunnel.test")?.established, 1);
  assert.equal(summary.hosts.find((h) => h.host === "never.invalid")?.established, 0);
  assert.deepEqual(mergeIntoLock(undefined, summary.hosts).added, ["tunnel.test"]);
});

const HEADER_LINE = JSON.stringify({ type: "session", v: 1, id: "s", startedAt: "2026-12-24T00:00:00.000Z", command: "agent", earwig: "0.1.0", platform: "test" });

test("an answer that may have come from the parent proxy is neither contact nor failure", () => {
  const session = parseSession(
    [
      HEADER_LINE,
      JSON.stringify({ type: "open", id: 1, t: 1, host: "maybe.test", port: 80, scheme: "http", action: "allow", category: "unknown" }),
      JSON.stringify({ type: "close", id: 1, t: 2, up: 120, down: 90, error: "the answer through the upstream proxy was 403; the host may not have been reached", unconfirmed: true }),
      JSON.stringify({ type: "end", t: 3, exitCode: 0 }),
    ].join("\n"),
  );
  const summary = summarize(session);
  const host = summary.hosts[0];
  assert.deepEqual([host?.established, host?.failed, host?.unconfirmed], [0, 0, 1]);
  assert.deepEqual([summary.totals.hosts, summary.totals.reached, summary.totals.unconfirmed], [1, 0, 1]);
  assert.deepEqual(mergeIntoLock(undefined, summary.hosts).added, [], "an unconfirmed host must not be locked in");
  const text = renderReport(summary);
  assert.match(text, /maybe\.test \[unconfirmed, plaintext\]/);
  assert.match(text, /cannot tell whether the host was reached/);
  const html = renderHtml(session, summary);
  assert.match(html, /Hosts reached<\/div><div class="value">0</);
  assert.match(html, /Hosts tried<\/div><div class="value">1</);
});

test("a host or process named like an object internal survives the lockfile and the summary", () => {
  const session = parseSession(
    [
      HEADER_LINE,
      JSON.stringify({ type: "open", id: 1, t: 1, host: "__proto__", port: 443, scheme: "tunnel", action: "allow", category: "unknown", dialed: true, proc: { pid: 5, label: "__proto__", chain: ["__proto__"] } }),
      JSON.stringify({ type: "close", id: 1, t: 2, up: 1, down: 1 }),
    ].join("\n"),
  );
  const summary = summarize(session);
  assert.deepEqual(Object.keys(summary.hosts[0]?.procs ?? {}), ["__proto__"]);
  const update = mergeIntoLock(undefined, summary.hosts);
  assert.deepEqual(update.added, ["__proto__"]);
  const file = join(tempDir(), "earwig.lock");
  writeLock(file, update.lock);
  const back = readLock(file);
  assert.deepEqual(Object.keys(back?.hosts ?? {}), ["__proto__"]);
  assert.deepEqual(mergeIntoLock(back, summary.hosts).added, [], "the host is covered once it has been written and read back");
  assert.equal(new Policy({ frozen: true, lockedHosts: Object.keys(back?.hosts ?? {}) }).decide("__proto__", "unknown").action, "allow");
});

test("direct connections are grouped by address and shown apart from proxied hosts", () => {
  const session = parseSession(
    [
      HEADER_LINE,
      JSON.stringify({ type: "direct", t: 300, remote: "203.0.113.7", port: 22, proc: { pid: 9, label: "ssh", chain: ["agent", "git fetch", "ssh"] } }),
      JSON.stringify({ type: "direct", t: 900, remote: "203.0.113.7", port: 22, proc: { pid: 12, label: "ssh", chain: ["agent", "git fetch", "ssh"] } }),
      JSON.stringify({ type: "direct", t: 500, remote: "2001:db8::5", port: 443, proc: { pid: 10, label: "node tool.js", chain: ["agent", "node tool.js"] } }),
      JSON.stringify({ type: "end", t: 1500, exitCode: 0 }),
    ].join("\n"),
  );
  const summary = summarize(session);
  assert.equal(summary.totals.direct, 2);
  assert.deepEqual(summary.direct.map((d) => [d.remote, d.port, { ...d.procs }]), [
    ["203.0.113.7", 22, { ssh: 2 }],
    ["2001:db8::5", 443, { "node tool.js": 1 }],
  ]);
  const text = renderReport(summary);
  assert.match(text, /No proxied connections were seen/);
  assert.match(text, /WENT AROUND EARWIG/);
  assert.match(text, /203\.0\.113\.7:22\s+ssh ×2/);
  assert.match(text, /\[2001:db8::5\]:443\s+node tool\.js/);
  assert.match(text, /2 addresses were reached directly, not through earwig/);
  const html = renderHtml(session, summary);
  assert.match(html, /Went around earwig/);
  assert.match(html, /203\.0\.113\.7:22/);
  assert.equal(renderReport(summarize(parseSession(SESSION))).includes("WENT AROUND"), false, "nothing is printed when nothing went around");
});

test("a host with one failed and one unconfirmed attempt is not called unreachable, and keeps its name", () => {
  const session = parseSession(
    [
      HEADER_LINE,
      JSON.stringify({ type: "open", id: 1, t: 1, host: "demo.test", port: 80, scheme: "http", action: "allow", category: "unknown" }),
      JSON.stringify({ type: "close", id: 1, t: 2, up: 0, down: 0, error: "connect failed", failed: true }),
      JSON.stringify({ type: "open", id: 2, t: 3, host: "demo.test", port: 80, scheme: "http", action: "allow", category: "unknown" }),
      JSON.stringify({ type: "close", id: 2, t: 4, up: 120, down: 90, error: "the answer through the upstream proxy was 403; the host may not have been reached", unconfirmed: true }),
    ].join("\n"),
  );
  const summary = summarize(session);
  const text = renderReport(summary, { width: 100 });
  assert.match(text, /demo\.test \[1 failed, 1 unconfirmed, plaintext\]/);
  assert.doesNotMatch(text, /unreachable/);
  const html = renderHtml(session, summary);
  assert.match(html, /demo\.test<span class="tag">1 failed<\/span><span class="tag">1 unconfirmed<\/span>/);
  assert.match(html, /the bytes went to your proxy; whether the host received them is not known/);
  assert.match(html, /data-tip="demo\.test: sent 120 B, received 90 B \(for some requests, delivery to the host is unconfirmed\)"/);
  // However many tags a row collects, a long host name is not cut down to nothing.
  const long = renderReport(summarize(parseSession(session.header ? [HEADER_LINE, JSON.stringify({ type: "open", id: 1, t: 1, host: "a-rather-long-host-name.example.test", port: 80, scheme: "http", action: "allow", category: "unknown" }), JSON.stringify({ type: "close", id: 1, t: 2, up: 0, down: 0, failed: true }), JSON.stringify({ type: "open", id: 2, t: 3, host: "a-rather-long-host-name.example.test", port: 80, scheme: "http", action: "allow", category: "unknown" }), JSON.stringify({ type: "close", id: 2, t: 4, up: 1, down: 1, unconfirmed: true })].join("\n") : "")), { width: 72 });
  assert.match(long, /a-rather-long-host-name/);
});

test("a very long session still renders", () => {
  const lines = [HEADER_LINE];
  for (let id = 1; id <= 150000; id++) lines.push(`{"type":"open","id":${id},"t":${id},"host":"h${id % 50}.test","port":443,"scheme":"tunnel","action":"allow","category":"unknown","dialed":true}`);
  const session = parseSession(lines.join("\n"));
  const summary = summarize(session);
  assert.equal(summary.totals.conns, 150000);
  assert.match(renderReport(summary, { width: 100 }), /h1\.test/);
  assert.match(renderHtml(session, summary), /h1\.test/);
});

test("the plaintext warning is about requests that went out, not ones blocked here", () => {
  const open = (id: number, action: string) => JSON.stringify({ type: "open", id, t: id, host: "plain.test", port: 80, scheme: "http", action, category: "unknown" });
  const blocked = summarize(parseSession([HEADER_LINE, open(1, "block"), JSON.stringify({ type: "close", id: 1, t: 2, up: 0, down: 0 })].join("\n")));
  assert.equal(blocked.hosts[0]?.plaintext, 1);
  assert.equal(blocked.hosts[0]?.plaintextSent, 0);
  assert.doesNotMatch(renderReport(blocked, { width: 100 }), /Plaintext HTTP was used/);
  const sent = summarize(parseSession([HEADER_LINE, open(1, "allow"), JSON.stringify({ type: "close", id: 1, t: 2, up: 90, down: 300 })].join("\n")));
  assert.equal(sent.hosts[0]?.plaintextSent, 1);
  assert.match(renderReport(sent, { width: 100 }), /Plaintext HTTP was used/);
  const failed = summarize(parseSession([HEADER_LINE, open(1, "allow"), JSON.stringify({ type: "close", id: 1, t: 2, up: 0, down: 0, failed: true })].join("\n")));
  assert.equal(failed.hosts[0]?.plaintextSent, 0);
});

test("a plaintext request turned away by a parent proxy still gets the warning", () => {
  const open = JSON.stringify({ type: "open", id: 1, t: 1, host: "plain.test", port: 80, scheme: "http", action: "allow", category: "unknown" });
  const refused = summarize(parseSession([HEADER_LINE, open, JSON.stringify({ type: "close", id: 1, t: 2, up: 0, down: 0, error: "upstream proxy requires authentication (407)", failed: true, leftMachine: true })].join("\n")));
  assert.equal(refused.hosts[0]?.plaintextSent, 1);
  assert.equal(refused.hosts[0]?.established, 0, "the host itself was still not reached");
  assert.match(renderReport(refused, { width: 100 }), /Plaintext HTTP was used/);
});

test("the report only suggests `earwig lock` when there is a reached host to accept", () => {
  const open = (id: number, host: string, action: string) => JSON.stringify({ type: "open", id, t: id, host, port: 443, scheme: "tunnel", action, category: "unknown", ...(action === "allow" ? { dialed: true } : { rule: "not in earwig.lock" }) });
  const close = (id: number) => JSON.stringify({ type: "close", id, t: id + 1, up: 0, down: 0 });
  const isLocked = () => false;
  const blockedOnly = summarize(parseSession([HEADER_LINE, open(1, "api.test", "block"), close(1)].join("\n")), isLocked);
  const text = renderReport(blockedOnly, { width: 110 });
  assert.match(text, /1 host is not in earwig\.lock\. None was reached/);
  assert.doesNotMatch(text, /accepts those reached/);
  const reached = summarize(parseSession([HEADER_LINE, open(1, "api.test", "allow"), close(1)].join("\n")), isLocked);
  assert.match(renderReport(reached, { width: 110 }), /`earwig lock` accepts those reached; `--frozen` refuses\./);
});
