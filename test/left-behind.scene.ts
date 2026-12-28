// Played by job.test.ts in a process group of its own. On macOS the group is
// one of the things that `leftBehind` goes by, and the test runner puts all
// test files into the same one, where they would see each other's processes.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { leftBehind, processesNow } from "../src/job.js";
import { tempDir } from "./helpers.js";

const ours = `scene-${process.pid}`;
const names = new Map<number, string>();
const { EARWIG_SESSION: _own, ...plain } = process.env;

/** Starts a program that outlives its parent, as `(program &)` in a script does. */
function orphan(name: string, session: string | undefined, program: string, args: string[], detached = false): void {
  const script = `const c = require("node:child_process").spawn(${JSON.stringify(program)}, ${JSON.stringify(args)}, { stdio: "ignore", detached: ${detached} }); console.log(c.pid); c.unref()`;
  names.set(Number(spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...plain, ...(session ? { EARWIG_SESSION: session } : {}) } }).stdout), name);
}

/** The code of a Node.js program that starts others and stays. Their names are known once `introduced` has returned. */
const file = join(tempDir(), "children");
const parentOf = (children: Record<string, { program: string; args: string[]; env?: NodeJS.ProcessEnv }>): string =>
  `for (const [name, { program, args, env }] of Object.entries(${JSON.stringify(children)})) require("node:fs").appendFileSync(${JSON.stringify(file)}, require("node:child_process").spawn(program, args, { stdio: "ignore", env: { ...process.env, ...env } }).pid + " " + name + "\\n"); ${idle}`;
async function introduced(count: number): Promise<void> {
  const lines = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : []);
  for (let i = 0; i < 500 && lines().length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  for (const line of lines()) names.set(parseInt(line), line.slice(line.indexOf(" ") + 1));
}

const idle = "setTimeout(() => {}, 8000)";
const sleep = { program: "/bin/sleep", args: ["8"] };
try {
  orphan("system program of the script around earwig", undefined, "/bin/sleep", ["8"]);
  const before = await processesNow();
  orphan("ours", ours, process.execPath, ["-e", parentOf({ "child of ours": sleep })]);
  orphan("of another session", `${ours}0`, process.execPath, ["-e", idle]);
  // Neither the program, which can be seen to have no id, nor its sleep, which shows nothing but has a parent.
  orphan("of somebody else", undefined, process.execPath, ["-e", parentOf({ "child of somebody else": sleep })]);
  // A build daemon runs jobs for many commands. One job of ours does not make the others ours.
  orphan("daemon", undefined, process.execPath, ["-e", parentOf({ "our job in a daemon": { program: process.execPath, args: ["-e", idle], env: { EARWIG_SESSION: ours } }, "another job in the daemon": sleep })]);
  orphan("system program with a group of its own", undefined, "/bin/sleep", ["8"], true);
  // macOS hides the environment of its own programs; there the process group decides. So it does for one without a usual environment.
  orphan("system program of ours", ours, "/bin/sleep", ["8"]);
  orphan("started with env -i", ours, "/usr/bin/env", ["-i", "A=1", process.execPath, "-e", idle]);
  await introduced(4);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const found = async (known: ReadonlySet<number>) => (await leftBehind({ sessionId: ours, before: known })).map((pid) => names.get(pid) ?? `stranger ${pid}`).sort();
  // macOS shows the environment of its own programs after all where its protection is off, as on GitHub's machines.
  const pid = [...names].find(([, name]) => name === "system program of ours")?.[0];
  const shown = process.platform !== "darwin" || spawnSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(ours);
  // Without a list of who was there first, a program that shows nothing gets the benefit of the doubt.
  console.log(JSON.stringify({ shown, found: await found(before), unsure: await found(new Set()) }));
} finally {
  for (const pid of names.keys()) if (pid) process.kill(pid);
}
