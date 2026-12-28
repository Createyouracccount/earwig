import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANGE_FLOOR, diffSessions, renderDiff } from "../src/diff.js";
import { parseSession } from "../src/store.js";
import { summarize } from "../src/summary.js";

interface Conn {
  host: string;
  up?: number;
  category?: string;
  action?: "allow" | "block";
  failed?: boolean;
  proc?: string;
}

/** A session summary built from a list of connections, one tunnel each. */
function session(id: string, conns: Conn[], extra: { command?: string; direct?: Array<[string, number]>; unfinished?: boolean; directScan?: boolean } = {}) {
  const scan = extra.directScan === undefined ? {} : { directScan: extra.directScan };
  const lines = [JSON.stringify({ type: "session", v: 1, id, startedAt: "2026-12-24T09:30:00.000Z", command: extra.command ?? "agent", earwig: "0.1.0", platform: "test", ...scan })];
  conns.forEach((conn, index) => {
    const allowed = (conn.action ?? "allow") === "allow";
    const proc = conn.proc ? { proc: { pid: 100 + index, label: conn.proc, chain: [conn.proc] } } : {};
    lines.push(JSON.stringify({ type: "open", id: index, t: index, host: conn.host, port: 443, scheme: "tunnel", action: conn.action ?? "allow", category: conn.category ?? "unknown", ...(allowed && !conn.failed ? { dialed: true } : {}), ...proc }));
    lines.push(JSON.stringify({ type: "close", id: index, t: index + 1, up: conn.up ?? 0, down: 0, ...(conn.failed ? { failed: true, error: "getaddrinfo ENOTFOUND" } : {}) }));
  });
  for (const [remote, port] of extra.direct ?? []) lines.push(JSON.stringify({ type: "direct", t: 5, remote, port }));
  if (!extra.unfinished) lines.push(JSON.stringify({ type: "end", t: 100, exitCode: 0 }));
  return summarize(parseSession(lines.join("\n")));
}

test("diffSessions sorts hosts into new, gone, changed and the same", () => {
  const before = session("old", [
    { host: "api.model.test", up: 100_000, category: "model-api" },
    { host: "registry.test", up: 2_000, category: "package-registry" },
    { host: "steady.test", up: 5_000 },
    { host: "small.test", up: 40 },
    { host: "flags.test", action: "block", category: "feature-flags" },
  ]);
  const after = session("new", [
    { host: "api.model.test", up: 650_000, category: "model-api" },
    { host: "steady.test", up: 7_000 },
    { host: "small.test", up: 400 },
    { host: "flags.test", up: 900, category: "feature-flags" },
    { host: "intake.logs.test", up: 1_500, category: "telemetry", proc: "agent" },
  ]);
  const diff = diffSessions(before, after);
  assert.deepEqual(diff.added.map((d) => d.host), ["intake.logs.test"]);
  assert.deepEqual(diff.removed.map((d) => d.host), ["registry.test"]);
  assert.deepEqual(diff.changed.map((d) => d.host).sort(), ["api.model.test", "flags.test"]);
  // Ten times as much, but only 360 bytes: under the floor, so not news.
  assert.deepEqual(diff.same.map((d) => d.host).sort(), ["small.test", "steady.test"]);
  assert.equal(diff.changed.find((d) => d.host === "flags.test")?.before?.outcome, "blocked");
  assert.equal(diff.changed.find((d) => d.host === "flags.test")?.after?.outcome, "reached");
  assert.deepEqual(diff.added[0]?.after?.procs, ["agent"]);
  assert.equal(diff.before.id, "old");
  assert.equal(diff.after.hosts, 5);
});

test("the change rule needs both the factor and the floor, in either direction", () => {
  const pair = (a: number, b: number) => diffSessions(session("a", [{ host: "h.test", up: a }]), session("b", [{ host: "h.test", up: b }]));
  assert.equal(pair(CHANGE_FLOOR, 2 * CHANGE_FLOOR).changed.length, 1, "doubling by exactly the floor counts");
  assert.equal(pair(2 * CHANGE_FLOOR, CHANGE_FLOOR).changed.length, 1, "halving counts the same way");
  assert.equal(pair(100_000, 150_000).changed.length, 0, "half as much again is not double");
  assert.equal(pair(0, CHANGE_FLOOR - 1).changed.length, 0);
  assert.equal(pair(0, CHANGE_FLOOR).changed.length, 1);
  assert.equal(pair(5_000, 5_000).same.length, 1);
});

test("an unreachable host that becomes reachable is a change, whatever the bytes", () => {
  const diff = diffSessions(session("a", [{ host: "h.test", failed: true }]), session("b", [{ host: "h.test", up: 10 }]));
  assert.equal(diff.changed[0]?.before?.outcome, "unreachable");
  assert.equal(diff.changed[0]?.after?.outcome, "reached");
});

test("direct connections are compared by address and port", () => {
  const diff = diffSessions(session("a", [], { direct: [["1.1.1.1", 443], ["2001:db8::1", 22]] }), session("b", [], { direct: [["1.1.1.1", 443], ["9.9.9.9", 853]] }));
  assert.deepEqual(diff.direct.added, ["9.9.9.9:853"]);
  assert.deepEqual(diff.direct.removed, ["[2001:db8::1]:22"]);
});

test("renderDiff lists each kind of change and fits the width", () => {
  const before = session("20261224-090000-000-aaaa", [
    { host: "api.model.test", up: 100_000, category: "model-api" },
    { host: "registry.test", up: 2_000, category: "package-registry", proc: "npm exec some-server" },
    { host: "steady.test", up: 5_000 },
  ]);
  const after = session("20261224-100000-000-bbbb", [
    { host: "api.model.test", up: 650_000, category: "model-api" },
    { host: "steady.test", up: 5_100 },
    { host: "intake.logs.test", up: 1_500, category: "telemetry", proc: "agent" },
    { host: "a-very-long-host-name-that-goes-on-and-on.subdomain.region.cloud-provider.example.test", action: "block" },
  ], { direct: [["1.1.1.1", 443]] });
  const text = renderDiff(diffSessions(before, after), { width: 96 });
  assert.match(text, /earwig diff · agent/);
  assert.match(text, /before {2}20261224-090000-000-aaaa · 3 hosts · 107\.0 kB sent/);
  assert.match(text, /NEW HOSTS \(2\)/);
  assert.match(text, /\+ intake\.logs\.test\s+Telemetry\s+1\.5 kB {2}agent/);
  assert.match(text, /\+ a-very-long-host\S*… \[blocked\]\s+Not in catalog/);
  assert.match(text, /NO LONGER TRIED \(1\)/);
  assert.match(text, /- registry\.test\s+Package registries\s+2\.0 kB {2}npm exec some-server/);
  assert.match(text, /CHANGED \(1\)/);
  assert.match(text, /~ api\.model\.test\s+100\.0 kB\s+650\.0 kB {2}×6\.5/);
  assert.match(text, /WENT AROUND EARWIG, NEW \(1\)\n\s+\+ 1\.1\.1\.1:443/);
  assert.match(text, /1 other host is in both sessions with similar amounts sent\./);
  assert.match(text, /Bytes received are not compared\./);
  assert.doesNotMatch(text, /has no end|were not compared/);
  for (const line of text.split("\n")) assert.ok(line.length <= 96, `line too long (${line.length}): ${line}`);
});

test("renderDiff says so when nothing differs, and when the commands differ", () => {
  const same = renderDiff(diffSessions(session("a", [{ host: "h.test", up: 10 }]), session("b", [{ host: "h.test", up: 12 }])));
  assert.match(same, /No difference: the same 1 host, the same outcomes, similar amounts sent\./);
  assert.doesNotMatch(same, /NEW HOSTS|CHANGED \(/);
  const other = renderDiff(diffSessions(session("a", [{ host: "h.test" }], { command: "claude" }), session("b", [{ host: "h.test" }], { command: "codex" })));
  assert.match(other, /earwig diff · claude → codex/);
  assert.match(other, /The sessions wrapped different commands/);
});

test("a host changed to blocked shows the outcome, not a ratio", () => {
  const text = renderDiff(diffSessions(session("a", [{ host: "h.test", up: 50_000 }]), session("b", [{ host: "h.test", action: "block" }])));
  assert.match(text, /~ h\.test\s+50\.0 kB\s+0 B {2}reached → blocked/);
});

test("a session with no end is compared, and the result says its numbers are incomplete", () => {
  const diff = diffSessions(session("a", [{ host: "h.test", up: 10 }]), session("b", [{ host: "h.test", up: 10 }], { unfinished: true }));
  assert.equal(diff.before.finished, true);
  assert.equal(diff.after.finished, false);
  const text = renderDiff(diff);
  assert.match(text, /The later session has no end: still running, or cut short\. Its numbers are incomplete\./);
  assert.doesNotMatch(text, /The earlier session/);
});

test("a session that did not look for direct connections is not said to have lost them", () => {
  const looked = session("a", [{ host: "h.test" }], { direct: [["1.1.1.1", 443]], directScan: true });
  const didNotLook = session("b", [{ host: "h.test" }], { directScan: false });
  const diff = diffSessions(looked, didNotLook);
  assert.deepEqual(diff.direct, { compared: false, added: [], removed: [] });
  const text = renderDiff(diff);
  assert.match(text, /Connections around earwig were not compared: one session did not look for them\./);
  assert.doesNotMatch(text, /WENT AROUND EARWIG/);
  // An older recording does not say whether it looked; it is compared as before.
  const older = session("c", [{ host: "h.test" }]);
  assert.equal(diffSessions(looked, older).direct.compared, true);
  assert.match(renderDiff(diffSessions(looked, older)), /WENT AROUND EARWIG BEFORE, NOT SEEN NOW \(1\)\n\s+- 1\.1\.1\.1:443/);
});

test("a host that was only ever blocked is listed as no longer tried", () => {
  const text = renderDiff(diffSessions(session("a", [{ host: "kept.test" }, { host: "gone.test", action: "block" }]), session("b", [{ host: "kept.test" }])));
  assert.match(text, /NO LONGER TRIED \(1\)[^\n]*\n\s+- gone\.test \[blocked\]/);
});

test("a category from a newer earwig is shown as not in the catalog instead of crashing", () => {
  const before = session("a", []);
  const after = session("b", [{ host: "h.test", category: "some-future-category" }]);
  assert.equal(after.hosts[0]?.category, "unknown");
  assert.match(renderDiff(diffSessions(before, after)), /\+ h\.test\s+Not in catalog/);
});
