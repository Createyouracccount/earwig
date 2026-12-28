import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionEvent } from "../src/types.js";
import { LiveLines, watchSessions } from "../src/watch.js";
import { tempDir } from "./helpers.js";

const header = (id: string, pid = process.pid) => JSON.stringify({ type: "session", v: 1, id, startedAt: "2026-12-25T00:00:00.000Z", command: `cmd-${id}`, earwig: "0", platform: "test", pid }) + "\n";
const open = (id: number, host: string, extra = {}) => JSON.stringify({ type: "open", id, t: id * 100, host, port: 443, scheme: "tunnel", action: "allow", category: "unknown", ...extra }) + "\n";
const END = JSON.stringify({ type: "end", t: 900, exitCode: 0 }) + "\n";

test("watch shows every connection of every session that runs while it watches, and none of those that were over", async () => {
  const dir = join(tempDir(), "sessions");
  mkdirSync(dir);
  const file = (id: string) => join(dir, `${id}.jsonl`);
  writeFileSync(file("over"), header("over") + open(1, "over.test") + END);
  writeFileSync(file("killed"), header("killed", 2 ** 22 + 1) + open(1, "killed.test"));
  writeFileSync(file("long"), header("long") + open(1, "long-1.test"));
  let out = "";
  const shown = async (text: string) => {
    for (let i = 0; i < 100 && !out.includes(text); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(out.includes(text), `${text} was not shown in:\n${out}`);
  };
  const stop = new AbortController();
  const watching = watchSessions(dir, (text) => (out += text), false, stop.signal);
  await shown("long-1.test");
  // A newer session starts, and one comes and goes between two looks.
  writeFileSync(file("newer"), header("newer") + open(1, "newer.test"));
  writeFileSync(file("quick"), header("quick") + open(1, "quick.test", { action: "block", proc: { pid: 1, label: "curl", chain: ["sh", "curl"] } }) + END);
  await shown("== session quick ended ==");
  // The older one goes on, with a line that is only half written at first.
  const line = open(2, "long-2.test");
  appendFileSync(file("long"), line.slice(0, 40));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!out.includes("long-2.test"));
  appendFileSync(file("long"), line.slice(40) + JSON.stringify({ type: "proc", id: 2, proc: { pid: 1, label: "node", chain: ["node"] } }) + "\n" + JSON.stringify({ type: "direct", t: 5, remote: "2001:db8::1", port: 22 }) + "\n");
  await shown("AROUND [2001:db8::1]:22");
  appendFileSync(file("long"), open(3, "evil\x1b[2J.test", { proc: { pid: 1, label: "x", chain: ["\x9b31mx"] } }));
  await shown("evil?[2J.test");
  stop.abort();
  await watching;
  assert.doesNotMatch(out, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/, "a recording cannot send commands to the terminal");
  assert.match(out, /BLOCK quick\.test:443 {2}Not in catalog {2}<- sh > curl/);
  assert.match(out, /== session long ==\n.*long-2\.test:443.*\n.*connection 2 was opened by node/, "each line stands under the session it belongs to");
  assert.match(out, /newer\.test/);
  assert.doesNotMatch(out, /over\.test|killed\.test/);
});

test("what a program does again and again is counted and said once a minute, and everything else keeps its line", () => {
  const live = new LiveLines(false);
  const chain = (...names: string[]) => ({ proc: { pid: 1, label: names.at(-1), chain: names } });
  const add = (t: number, host: string, extra = {}) => live.add({ ...JSON.parse(open(1, host, extra)), t } as SessionEvent);
  const poll = chain("claude", "gh");
  assert.match(add(1000, "api.test", poll).join(), /^ {4}1\.0s {7}api\.test:443 {2}Not in catalog {2}<- claude > gh$/);
  for (let t = 3000; t < 60_000; t += 2000) assert.deepEqual(add(t, "api.test", poll), []);
  // Each of these is something else, however often the first one comes.
  assert.equal(add(59_100, "other.test", poll).length, 1);
  assert.equal(add(59_200, "api.test", chain("claude", "node")).length, 1);
  assert.match(add(59_300, "api.test", { ...poll, action: "block" }).join(), /BLOCK/);
  assert.equal(live.add({ type: "direct", t: 59_400, remote: "192.0.2.1", port: 443, ...poll } as SessionEvent).length, 1);
  assert.equal(add(59_500, "api.test").length, 1);
  assert.equal(add(59_600, "api.test").length, 1, "nobody knows whether it was the same program");
  // Any event says what has been counted for a minute, not only the next of its kind.
  const [counted, news, ...rest] = add(61_500, "late.test", poll);
  assert.match(counted ?? "", /^ {3}61\.5s {7}api\.test:443 .* <- claude > gh {2}\(29 more since 1\.0s\)$/);
  assert.match(news ?? "", /late\.test:443/);
  assert.equal(rest.length, 0);
  assert.deepEqual(add(62_000, "api.test", poll), []);
  assert.match(live.add({ type: "end", t: 63_000, exitCode: 0 } as SessionEvent).join(), /api\.test.*\(1 more since 61\.5s\)$/);
  // After a quiet minute it is news again.
  assert.match(add(130_000, "api.test", poll).join(), /^ {2}130\.0s .* gh$/);
});
