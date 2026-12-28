import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stepsNote, targetOf } from "../src/steps.js";
import { tempDir } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const RECORD = "11111111-2222-3333-4444-555555555555";

/**
 * Behaves like Claude Code as far as earwig can tell: a file named after the
 * process id while it runs, and a record of its session.
 */
const AGENT = `
const fs = require("node:fs"), path = require("node:path");
const home = process.env.CLAUDE_CONFIG_DIR;
const write = (file, rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\\n")); };
const at = (ms) => new Date(Date.now() + ms).toISOString();
const call = (id, when, name, input, output, more = {}) => [
  { type: "assistant", timestamp: at(when), message: { content: [{ type: "tool_use", id, name, input }] } },
  { type: "user", timestamp: at(when + 20), message: { content: [{ type: "tool_result", tool_use_id: id, content: output, ...more }] } },
];
const pidFile = path.join(home, "sessions", process.pid + ".json");
write(pidFile, [{ pid: process.pid, sessionId: "${RECORD}" }]);
write(path.join(home, "projects", "p", "${RECORD}.jsonl"), [
  ...call("old", -60000, "Read", { file_path: "/x/before.txt" }, "from an earlier run"),
  ...call("new", 60000, "Read", { file_path: "/x/after.txt" }, "from a later one"),
  ...call("a", 0, "Read", { file_path: "/x/<b>plan.txt" }, "twelve bytes"),
  ...call("b", 30, "Bash", { command: "TOKEN=s3cret curl https://example.com/private-path" }, "no", { is_error: true }),
]);
write(path.join(home, "projects", "p", "${RECORD}", "subagents", "agent-1.jsonl"), call("c", 60, "WebFetch", { url: "https://docs.test/private-path" }, "x"));
setTimeout(() => fs.rmSync(pidFile), 900);
`;

function run(command: string[], prepare: (config: string) => void = () => {}) {
  const home = tempDir();
  const config = join(home, "claude");
  mkdirSync(join(config, "sessions"), { recursive: true });
  prepare(config);
  const env = { ...process.env, EARWIG_HOME: home, CLAUDE_CONFIG_DIR: config, NO_COLOR: "1" };
  const [first, second] = [join(home, "run.html"), join(home, "report.html")];
  const result = spawnSync(process.execPath, [CLI, `--html=${first}`, "--", ...command], { cwd: home, env, encoding: "utf8" });
  const again = spawnSync(process.execPath, [CLI, "report", "--html", second], { cwd: home, env, encoding: "utf8" });
  assert.equal(again.status, 0, again.stderr);
  const html = readFileSync(first, "utf8");
  assert.equal(readFileSync(second, "utf8"), html, "the page is the same when it is made later");
  return { ...result, html };
}

test("the steps of an agent are on the page next to the connections, without what the commands said", () => {
  // Through a shell, as with npx: the agent is not the command itself.
  const { stderr, html } = run(["sh", "-c", '"$0" -e "$1"; true', process.execPath, AGENT]);
  assert.match(stderr, /Claude Code made 3 tool calls meanwhile \(Bash, Read, WebFetch\)/);
  assert.match(html, /What the agent did, and what went over the network/);
  assert.match(html, /Every step of the agent \(3\)/);
  assert.match(html, /&lt;b&gt;plan\.txt/);
  assert.match(html, /docs\.test/);
  assert.match(html, /12 B/);
  assert.match(html, />subagent</);
  assert.match(html, />failed</);
  assert.doesNotMatch(html, /s3cret|private-path|before\.txt|after\.txt|<b>plan/);
});

test("an agent that was running before, or started outside the command, is left out", () => {
  // This test's own process stands for one that starts elsewhere meanwhile, process 1 for one that was there.
  const outside = `require("node:fs").writeFileSync(process.env.CLAUDE_CONFIG_DIR + "/sessions/${process.pid}.json", '{"sessionId":"${RECORD}"}'); setTimeout(() => {}, 700)`;
  const { stderr, html } = run([process.execPath, "-e", outside], (config) => {
    writeFileSync(join(config, "sessions", "1.json"), JSON.stringify({ sessionId: RECORD }));
    mkdirSync(join(config, "projects", "p"), { recursive: true });
    writeFileSync(join(config, "projects", "p", `${RECORD}.jsonl`), JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() + 300).toISOString(), message: { content: [{ type: "tool_use", id: "q", name: "Read", input: {} }] } }));
  });
  assert.doesNotMatch(stderr, /Claude Code made/);
  assert.doesNotMatch(html, /What the agent did/);
});

test("a step names a file, a program or a host, and nothing else", () => {
  const of = (tool: string, fields: Record<string, unknown>) => targetOf({ tool, fields, input: "" });
  assert.equal(of("Read", { file_path: "/a/b/c.txt" }), "c.txt");
  assert.equal(of("Bash", { command: "cd /tmp/secret && A=1 /usr/bin/git log --author=x" }), "git");
  assert.equal(of("shell", { command: ["bash", "-lc", "sed -n 1,2p notes"] }), "sed");
  assert.equal(of("shell", { command: ["echo", "a secret"] }), "echo");
  assert.equal(targetOf({ tool: "exec", fields: {}, input: 'text(await tools.exec_command({cmd:"cd src && git log \\"x\\""}))' }), "git");
  assert.equal(of("WebFetch", { url: "https://user:pw@h.test/p?q=1" }), "h.test");
  assert.equal(of("Bash", { command: "'odd' $(x)" }), undefined);
  assert.equal(of("mcp__drive__upload", { token: "x" }), undefined);
  assert.equal(stepsNote([]), undefined);
});
