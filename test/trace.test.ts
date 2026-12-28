import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { recordsWith } from "../src/records.js";
import { decodeText, formatShare, namesFile, Passages, ranges, renderTrace, traceFile, traceNotes, traceVerdict } from "../src/trace.js";
import { renderTraceHtml } from "../src/trace-html.js";
import { tempDir } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ROWS = Array.from({ length: 40 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")},customer number ${i},${1000 + i * 37},${(i * 7919) % 9973}`);

/** A machine with one file on it, and agent records that a test fills in. */
function machine(content: string | Uint8Array = `${ROWS.join("\n")}\n`, name = "sales.csv") {
  const home = tempDir();
  const cwd = join(home, "work");
  const file = join(cwd, name);
  mkdirSync(cwd);
  writeFileSync(file, content);
  let clock = Date.now();
  const stamp = () => new Date((clock += 1000)).toISOString();
  const save = (path: string, rows: object[]) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  };
  const base = { cwd, entrypoint: "cli" };
  return {
    home,
    cwd,
    file,
    roots: [
      { agent: "claude-code" as const, dir: join(home, "claude", "projects") },
      { agent: "codex" as const, dir: join(home, "codex", "sessions") },
    ],
    claude: (id: string, rows: object[]) => save(join(home, "claude", "projects", "p", `${id}.jsonl`), rows),
    codex: (id: string, rows: object[]) => save(join(home, "codex", "sessions", "2026", `${id}.jsonl`), rows),
    /** The two rows Claude Code writes for a tool call. */
    call: (id: string, tool: string, input: object, output?: unknown): object[] => [
      { ...base, type: "assistant", timestamp: stamp(), message: { model: "claude-x", content: [{ type: "tool_use", id, name: tool, input }] } },
      ...(output === undefined ? [] : [{ ...base, type: "user", timestamp: stamp(), message: { content: [{ type: "tool_result", tool_use_id: id, content: output }] } }]),
    ],
    row: (more: object) => ({ ...base, timestamp: stamp(), ...more }),
  };
}

test("the lines a tool gave the model are counted, whatever stands around them", async () => {
  const m = machine();
  const numbered = ROWS.slice(0, 10).map((row, i) => `${String(i + 1).padStart(6)}\t${row}`).join("\n");
  m.claude("s1", [
    ...m.call("a", "Read", { file_path: m.file, limit: 10 }, [{ type: "text", text: numbered }]),
    ...m.call("b", "Bash", { command: "tail -n 5 sales.csv | python3 parse.py", description: "Show the last rows" }, JSON.stringify(ROWS.slice(35).map((row) => row.split(",")))),
    ...m.call("c", "Bash", { command: "wc -l sales.csv" }, "40 sales.csv"),
  ]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.equal(trace.lines, 40);
  assert.deepEqual(trace.given.ranges, [[0, 9], [35, 39]]);
  assert.ok(Math.abs(trace.given.share - 15 / 40) < 0.03, String(trace.given.share));
  assert.deepEqual(trace.sessions[0]?.calls.map((call) => [call.tool, call.about, call.lines]), [["Read", "sales.csv", 10], ["Bash", "Show the last rows", 5], ["Bash", "wc", 0]]);
  assert.match(traceVerdict(trace), /^3[678]% of its text was given to a model: 15 of 40 lines/);
});

test("attached files, pasted text and Codex sessions count as well", async () => {
  const m = machine();
  m.claude("s1", [
    m.row({ type: "attachment", attachment: { type: "file", filename: m.file, content: { type: "text", file: { filePath: m.file, content: ROWS.slice(0, 20).join("\n") } } } }),
    m.row({ type: "user", message: { content: `What is odd in sales.csv?\n${ROWS[25]}` } }),
    m.row({ type: "user", message: { content: "Please read sales.csv" } }),
  ]);
  const at = new Date().toISOString();
  m.codex("rollout-1", [
    { type: "session_meta", timestamp: at, payload: { id: "codex-1", cwd: m.cwd, originator: "codex_exec" } },
    { type: "turn_context", timestamp: at, payload: { model: "gpt-x" } },
    { type: "response_item", timestamp: at, payload: { type: "function_call", name: "shell", call_id: "z", arguments: JSON.stringify({ command: ["bash", "-lc", "sed -n 30,31p sales.csv"] }) } },
    { type: "response_item", timestamp: at, payload: { type: "function_call_output", call_id: "z", output: `Exit code: 0\n${ROWS[29]}\n${ROWS[30]}` } },
  ]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(trace.given.ranges, [[0, 19], [25, 25], [29, 30]]);
  const claude = trace.sessions.find((session) => session.agent === "claude-code");
  const codex = trace.sessions.find((session) => session.agent === "codex");
  assert.deepEqual(claude?.calls.map((call) => call.tool), ["(attached)", "(your message)"], "a message that only names the file gave nothing away");
  assert.deepEqual([codex?.id, codex?.app, codex?.models, codex?.lines], ["codex-1", "codex_exec", ["gpt-x"], 2]);
});

test("a forked session's copy of earlier calls is counted once, and other files of the same name are not", async () => {
  const m = machine();
  const read = m.call("a", "Read", { file_path: m.file }, ROWS.join("\n"));
  m.claude("s1", read);
  m.claude("s2", [...read, ...m.call("b", "Read", { file_path: "/somewhere/else/sales.csv" }, "a,b,c\nnothing alike here at all"), ...m.call("c", "Bash", { command: "cat old-sales.csv sales.csv.bak" }, "x")]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(trace.sessions.map((session) => session.calls.map((call) => call.tool)), [["Read"]]);
  assert.equal(formatShare(trace.given.share), "100%");
});

test("on Windows, a record is found whatever the case of the file's name in it", async () => {
  const dir = tempDir();
  const write = (name: string, text: string) => (writeFileSync(join(dir, name), text), { agent: "codex" as const, file: join(dir, name), size: text.length, born: 0 });
  const files = [write("a.jsonl", '{"path":"C:\\\\work\\\\REPORT Äö.txt"}'), write("b.jsonl", '{"path":"other.txt"}')];
  const names = async (text: string, anyCase: boolean) => (await recordsWith(files, [text], anyCase)).hits.map((hit) => hit.file);
  assert.deepEqual(await names("Report äÖ.TXT", true), [join(dir, "a.jsonl")]);
  assert.deepEqual(await names("Other.TXT", true), [join(dir, "b.jsonl")]);
  assert.deepEqual(await names("Report äÖ.TXT", false), []);
});

test("a copy of the text without the file's path needs more than a line in common", async () => {
  const m = machine();
  m.claude("s1", [
    ...m.call("a", "Bash", { command: "cat /tmp/other/sales.csv" }, ROWS.slice(0, 12).join("\n")),
    ...m.call("b", "Bash", { command: "cat notes.txt" }, `see ${ROWS[3]}`),
  ]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(trace.sessions[0]?.calls.map((call) => call.lines), [12]);
});

test("what an agent wrote is told apart from what it was given, and senders and MCP servers are pointed out", async () => {
  const m = machine();
  m.claude("s1", [
    ...m.call("a", "Write", { file_path: m.file, content: `${ROWS.join("\n")}\n` }, "File created successfully"),
    ...m.call("b", "Bash", { command: `cd /x && curl -F f=@${m.file} https://example.com` }, "ok"),
    ...m.call("c", "Bash", { command: `grep -E "curl|wget" sales.csv` }, ""),
    ...m.call("d", "mcp__drive__upload", { path: m.file }, "done"),
  ]);
  const trace = await traceFile(m.file, { roots: m.roots });
  const calls = trace.sessions[0]?.calls ?? [];
  assert.deepEqual([trace.given.lines, trace.wrote.lines, calls[0]?.wrote], [0, 40, 40]);
  assert.deepEqual(calls.map((call) => call.senders), [undefined, ["curl"], undefined, undefined], "searching for the word curl is not using it");
  assert.equal(calls[3]?.passedTo, "drive");
  assert.match(traceVerdict(trace), /none of its text was found in what a model was given\. An agent wrote 100% of it\./);
  assert.equal(traceNotes(trace).length, 2);
});

test("a command is never repeated in a report, because it can hold secrets", async () => {
  const m = machine();
  m.claude("s1", m.call("a", "Bash", { command: `TOKEN=s3cret-value curl -H "Authorization: hunter2" -F f=@${m.file} https://example.com/private-path` }, ROWS[0]));
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.equal(trace.sessions[0]?.calls[0]?.about, "curl");
  m.claude("s2", [
    ...m.call("b", "Bash", { command: `cat ${m.file}`, description: "Run with API_TOKEN=s3cret-value and Authorization: Bearer hunter2 on sales.csv" }, "x"),
    ...m.call("c", "shell", { command: ["echo", "s3cret-value", m.file] }, "x"),
    ...m.call("d", "Bash", { command: `cat ${m.file}`, description: "Look for sk-ant-hunter2AAAABBBBCCCC1234 in it" }, "x"),
  ]);
  const more = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(more.sessions.flatMap((session) => session.calls.map((call) => call.about)).sort(), ["Look for … in it", "Run with API_TOKEN=… and Authorization: … on sales.csv", "curl", "echo"]);
  for (const one of [trace, more]) for (const text of [JSON.stringify(one), renderTrace(one), renderTraceHtml(one)]) assert.doesNotMatch(text, /s3cret|hunter2|private-path/);
});

test("a file in an older encoding is recognised as it is, and when a program garbled its letters", async () => {
  // "매출" and "합계" in EUC-KR, which is not valid UTF-8.
  const korean = Buffer.concat(ROWS.map((row) => Buffer.concat([Buffer.from([0xb8, 0xc5, 0xc3, 0xe2, 0x2c]), Buffer.from(row), Buffer.from([0x2c, 0xc7, 0xd5, 0xb0, 0xe8, 0x0a])])));
  const m = machine(korean);
  const [right, garbled] = decodeText(korean) ?? [];
  assert.match(right ?? "", /^매출,/);
  for (const [id, text] of [["s1", right], ["s2", garbled]] as const) {
    m.claude(id, m.call(id, "Read", { file_path: m.file }, text));
  }
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(trace.sessions.map((session) => formatShare(session.share)), ["100%", "100%"]);
});

test("a line that the file has many times counts as often as it was given", async () => {
  const same = "monthly total for customer account seven";
  const rows = [...Array.from({ length: 50 }, () => same), ...ROWS.map((row) => `${row},paid in full by bank transfer today`)];
  const m = machine(`${rows.join("\n")}\n`);
  m.claude("s1", [
    ...m.call("a", "Bash", { command: "head -n 1 sales.csv" }, same),
    ...m.call("b", "Bash", { command: "sed -n 61p sales.csv" }, rows[60]),
  ]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(trace.sessions[0]?.calls.map((call) => call.ranges), [[[0, 0]], [[60, 60]]], "the part that all rows share points to the row that the rest points to");
  assert.equal(trace.given.lines, 2);
});

test("text that a script gave back inside JSON is read", async () => {
  const m = machine();
  m.claude("s1", m.call("a", "exec", { command: "cat sales.csv" }, JSON.stringify({ status: "ok", output: `${ROWS.join("\n")}\n` })));
  assert.equal(formatShare((await traceFile(m.file, { roots: m.roots })).given.share), "100%");
});

test("a call whose answer is only in a later copy of the session has it", async () => {
  const m = machine();
  const [asked, answered] = m.call("a", "Read", { file_path: m.file }, ROWS.join("\n"));
  m.claude("s1", [asked as object]);
  m.claude("s2", [asked as object, answered as object]);
  m.claude("s3", [asked as object]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual(trace.sessions.map((session) => [session.id, session.calls.length, session.lines]), [["s2", 1, 40]]);
});

test("a write that failed, or was never answered, wrote nothing", async () => {
  const m = machine();
  const content = ROWS.join("\n");
  const [asked, answered] = m.call("a", "Write", { file_path: m.file, content }, "EACCES: permission denied") as Array<{ message: { content: object[] } }>;
  Object.assign(answered?.message.content[0] ?? {}, { is_error: true });
  m.claude("s1", [asked as object, answered as object, ...m.call("b", "Write", { file_path: m.file, content })]);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.deepEqual([trace.sessions[0]?.calls.length, trace.wrote.lines], [2, 0]);
});

test("a record older than the file is searched, and one that cannot be read is mentioned", async () => {
  const m = machine();
  m.claude("s1", m.call("a", "Read", { file_path: m.file }, ROWS.join("\n")));
  // As an editor or git does: a new file under the same name.
  writeFileSync(`${m.file}.new`, readFileSync(m.file));
  await new Promise((resolve) => setTimeout(resolve, 20));
  renameSync(`${m.file}.new`, m.file);
  assert.equal((await traceFile(m.file, { roots: m.roots })).given.lines, 40);
  if (process.platform === "win32" || process.getuid?.() === 0) return; // Such permissions do not hold root back, and Windows has none.
  chmodSync(join(m.home, "claude", "projects", "p", "s1.jsonl"), 0);
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.equal(trace.sessions.length, 0);
  assert.match(renderTrace(trace), /1 record could not be read to the end, so something may be missing here/);
});

test("UTF-16 is text, with a mark at its start or without", () => {
  const plain = "a row of plain words, 12345\n";
  const little = Buffer.from(plain, "utf16le");
  assert.deepEqual(decodeText(little), [plain]);
  assert.deepEqual(decodeText(Buffer.from(little).swap16()), [plain]);
  assert.deepEqual(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), little])), [plain]);
  assert.equal(decodeText(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 3, 0, 62, 0])), undefined);
});

test("a file that is not text is listed without a share", async () => {
  const m = machine(new Uint8Array([0x89, 0x50, 0, 0, 1, 2, 3]), "photo.png");
  m.claude("s1", m.call("a", "Read", { file_path: m.file }, [{ type: "image", source: { data: "…" } }]));
  const trace = await traceFile(m.file, { roots: m.roots });
  assert.match(traceVerdict(trace), /1 call in 1 session touched this file\. How much of it a model was given is not known: it is not a text file\./);
  assert.match(renderTrace(trace), /gave the model a picture or document/);
  assert.match(renderTraceHtml(trace), /not known/);
});

test("short keys are compared, and lines that say nothing are not", () => {
  const passages = new Passages("API_KEY=sk-live-4f9a8b7c6d\n});\n\nPORT=80\n");
  assert.deepEqual([passages.lines, passages.tooShort], [4, [1, 2, 3]]);
  assert.deepEqual(passages.measure(passages.find('the key is "sk-live-4f9a8b7c6d" (API_KEY)')).lines, []);
  assert.deepEqual(passages.measure(passages.find("export API_KEY='sk-live-4f9a8b7c6d'")).lines, [0]);
});

test("a file is recognised by its path however it is written", () => {
  const file = "/Users/x/My Files/a.txt";
  const is = (text: string, cwd?: string) => namesFile(text, file, cwd, "/Users/x");
  assert.equal(is("cat '/Users/x/My Files/a.txt'"), "path");
  assert.equal(is("cat /Users/x/My\\ Files/a.txt"), "path");
  assert.equal(is("cat ~/My\\ Files/a.txt"), "path");
  assert.equal(is("cat a.txt", "/Users/x/My Files"), "path");
  assert.equal(is("cat ../a.txt", "/Users/x/My Files/deep"), "path");
  assert.equal(is("cat a.txt", "/elsewhere"), "name");
  assert.equal(is("cat a.txt", "/Users/x"), "name", "there may be one with that name right there");
  assert.equal(is("cd 'My Files' && cat a.txt", "/Users/x"), "path");
  assert.equal(is("cd /tmp && cat a.txt", "/Users/x/My Files"), "name");
  assert.equal(is('cd "$DIR" && cat a.txt', "/Users/x/My Files"), "name");
  assert.equal(is("cat '/backup/Users/x/My Files/a.txt'"), "name", "where a path with spaces starts cannot be told");
  assert.equal(namesFile("cat /backup/repo/a.txt", "/repo/a.txt", "/repo"), undefined);
  assert.equal(is("open file:///Users/x/My Files/a.txt"), "path");
  assert.equal(is("cat /tmp/a.txt", "/Users/x/My Files"), undefined);
  assert.equal(is("cat ba.txt a.txt.old", "/Users/x/My Files"), undefined);
  assert.deepEqual(ranges([0, 1, 2, 7]), [[0, 2], [7, 7]]);
});

test("the command prints, and writes a page and JSON", () => {
  const m = machine();
  m.claude("s1", m.call("a", "Read", { file_path: m.file }, ROWS.join("\n")));
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "trace", ...args], { cwd: m.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: join(m.home, "claude"), CODEX_HOME: join(m.home, "codex"), EARWIG_HOME: m.home, NO_COLOR: "1" }, encoding: "utf8" });
  assert.match(run("sales.csv").stdout, /100% of its text was given to a model: 40 of 40 lines/);
  assert.equal(JSON.parse(run("sales.csv", "--json").stdout).given.lines, 40);
  assert.equal(run("sales.csv", "--html", "out.html", "--json=out.json").status, 0);
  const html = readFileSync(join(m.cwd, "out.html"), "utf8");
  assert.match(html, /Which parts a model was given/);
  assert.doesNotMatch(html, /src=|https?:\/\/(?!www\.w3\.org)/, "the page loads nothing");
  assert.deepEqual([run().status, run("missing.csv").status], [2, 1]);
  assert.match(run("missing.csv").stderr, /does not exist/);
});
