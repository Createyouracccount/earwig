import { type ChildProcess, spawn } from "node:child_process";
import { lstatSync, readFileSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { win32 } from "node:path";
import type { ProcRow } from "./attribution.js";

/**
 * What only Windows needs: finding the file behind a command's name, starting a
 * batch file without its arguments being read as commands, and listing processes
 * with their parents, which no small tool of the system does.
 */

/** The full path, because Windows looks for a bare name in the current folder first, which can be anybody's repository. */
export const systemTool = (...parts: string[]) => win32.join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);

/** Finds the name in any case. `process.env` itself ignores the case, a copy of it does not. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((known) => known.toUpperCase() === name.toUpperCase());
  return key && env[key];
}

interface Launch {
  file: string;
  args: string[];
  /** The arguments are quoted already, for `cmd.exe`. */
  verbatim?: true;
}

export interface Files {
  isFile: (path: string) => boolean;
  read: (path: string) => string;
}

const DISK: Files = {
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      try {
        return lstatSync(path).isSymbolicLink(); // An app from the Store is a link that only the system can follow.
      } catch {
        return false;
      }
    }
  },
  read: (path) => readFileSync(path, "utf8"),
};

const RUNNABLE = [".com", ".exe", ".bat", ".cmd"];

/** Searches as a shell does, except that the current folder is left out. */
export function findProgram(program: string, env: NodeJS.ProcessEnv, cwd: string, files: Files = DISK): string | undefined {
  const listed = (envValue(env, "PATHEXT") ?? "").toLowerCase().split(";").filter((extension) => RUNNABLE.includes(extension));
  const extensions = listed.length ? listed : RUNNABLE;
  const names = extensions.map((extension) => program + extension);
  if (RUNNABLE.includes(win32.extname(program).toLowerCase())) names.unshift(program);
  const folders = /[\\/]|^[a-z]:/i.test(program) ? [""] : (envValue(env, "PATH") ?? "").split(";").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  for (const folder of folders) {
    for (const name of names) {
      const file = win32.resolve(cwd, folder, name);
      if (files.isFile(file)) return file;
    }
  }
  return undefined;
}

/** How the batch files that npm makes begin, and how they go on for a Node.js script, without indentation and empty lines. */
const SHIM_START = "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n";
const SHIM_NODE = 'IF EXIST "%dp0%\\node.exe" (\nSET "_prog=%dp0%\\node.exe"\n) ELSE (\nSET "_prog=node"\nSET PATHEXT=%PATHEXT:;.JS;=;%\n)\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ';

/**
 * What a batch file made by npm runs, as a path relative to the batch file.
 * Started directly, it gets its arguments unchanged, and Ctrl-C does not end in
 * "Terminate batch job (Y/N)?". Undefined for any other batch file: only the
 * spacing, and the case of the first lines, may differ.
 */
export function npmShim(text: string): { target: string; node: boolean } | undefined {
  const plain = text.trim().replace(/[ \t]+/g, " ").replace(/ ?\r?\n\s*/g, "\n");
  if (!plain.toLowerCase().startsWith(SHIM_START.toLowerCase())) return undefined;
  const rest = plain.slice(SHIM_START.length);
  const node = rest.startsWith(SHIM_NODE);
  if (!/^"%dp0%\\[^"%]+" %\*$/.test(node ? rest.slice(SHIM_NODE.length) : rest)) return undefined;
  const target = /"%dp0%\\([^"%]+)"[ \t]+%\*\s*$/.exec(text)?.[1]; // From the file itself: in a path, every space counts.
  return target && (node || /\.exe$/i.test(target)) ? { target, node } : undefined;
}

/**
 * Quotes one argument for the program that gets it in the end, then puts a `^`
 * before every character that `cmd.exe` acts on. A quote inside the argument
 * makes `cmd.exe` lose count when the batch file hands it on, so then the `^` are
 * added for that second reading as well.
 */
export function batchArgument(argument: string): string {
  if (/^[\w.:\\/@+-]+$/.test(argument)) return argument; // As a shell passes it on, and shorter.
  const quoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  const once = quoted.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
  return argument.includes('"') ? once.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&") : once;
}

/** `cmd.exe` takes 8191 characters as one command, its own name and options included. */
const MAX_BATCH_LINE = 8100;

/** Throws an error with the code ENOENT when there is no such program. */
export function windowsLaunch(command: readonly string[], env: NodeJS.ProcessEnv, cwd = process.cwd(), files: Files = DISK): Launch {
  const [program = "", ...args] = command;
  const file = findProgram(program, env, cwd, files);
  if (!file) {
    if (/[\\/]/.test(program) && files.isFile(win32.resolve(cwd, program))) throw new Error("Windows starts .exe, .com, .bat and .cmd files. For a script, name the program that runs it");
    throw Object.assign(new Error(`${program} was not found`), { code: "ENOENT" });
  }
  if (!/\.(?:bat|cmd)$/i.test(file)) return { file, args };
  const shim = npmShim(files.read(file));
  if (shim) {
    const dir = win32.dirname(file);
    const target = win32.join(dir, shim.target);
    if (files.isFile(target)) {
      if (!shim.node) return { file: target, args };
      const own = win32.join(dir, "node.exe");
      return { file: files.isFile(own) ? own : (findProgram("node", env, cwd, files) ?? process.execPath), args: [target, ...args] };
    }
  }
  // A line break ends the command for cmd.exe, and there is no way to write one that does not.
  if (args.some((argument) => /[\r\n]/.test(argument))) throw new Error(`${win32.basename(file)} is a batch file, and Windows cannot pass an argument with a line break to one`);
  const line = [file.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&"), ...args.map(batchArgument)].join(" ");
  if (line.length > MAX_BATCH_LINE) throw new Error(`${win32.basename(file)} is a batch file, and Windows takes about ${MAX_BATCH_LINE} characters for one at most. These are ${line.length} with the quoting they need`);
  return { file: systemTool("cmd.exe"), args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

/** Follows the rules that programs on Windows split their command line by. The first argument is the program. */
export function splitCommandLine(line: string): string[] {
  const args: string[] = [];
  const first = /^\s*(?:"([^"]*)"?|(\S+))\s*/.exec(line);
  if (!first) return args;
  args.push(first[1] ?? first[2] ?? "");
  let current: string | undefined;
  let quoted = false;
  for (let i = first[0].length; i < line.length; i++) {
    const char = line[i] as string;
    if (!quoted && (char === " " || char === "\t")) {
      if (current !== undefined) args.push(current);
      current = undefined;
      continue;
    }
    current ??= "";
    if (char === "\\") {
      // Backslashes count only in front of a quote: two are one, and an odd one makes the quote an ordinary character.
      const run = (/^\\+/.exec(line.slice(i)) as RegExpExecArray)[0].length;
      const beforeQuote = line[i + run] === '"';
      current += "\\".repeat(beforeQuote ? run >> 1 : run);
      i += run - 1;
      if (beforeQuote && run % 2) {
        current += '"';
        i += 1;
      }
    } else if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else quoted = !quoted;
    } else current += char;
  }
  if (current !== undefined) args.push(current);
  return args;
}

/** As `HELPER` writes a process. `born` is in milliseconds since 1970. */
type Listed = [pid: number, ppid: number, name: string | null, commandLine: string | null, born: number];

/** The arguments only serve to name a process, so they get the form they have elsewhere: `/` in paths and no drive. */
export function parseProcessList(json: string): Map<number, ProcRow> {
  const table = new Map<number, ProcRow>();
  for (const [pid, ppid, name, commandLine, born] of JSON.parse(json) as Listed[]) {
    const args = splitCommandLine(commandLine ?? "").slice(1);
    table.set(pid, {
      pid,
      ppid,
      exe: (name ?? "").replace(/\.(?:exe|com)$/i, ""),
      args: args.map((argument) => (argument.startsWith("-") ? argument : argument.replace(/^[a-z]:(?=[\\/])/i, "").replaceAll("\\", "/"))),
      exact: true,
      whole: true,
      born,
    });
  }
  // The id of a parent that has ended may belong to another process by now, one that is younger than its supposed child.
  for (const row of table.values()) {
    const parent = table.get(row.ppid);
    if (row.pid === row.ppid || (parent?.born && row.born && parent.born > row.born)) row.ppid = 0;
  }
  return table;
}

/** Writes the list of processes as one line for every line it reads, and ends when its input does, which is when earwig has ended. */
const HELPER = [
  "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
  "while ($null -ne [Console]::In.ReadLine()) {",
  "  $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ForEach-Object {",
  "    $born = 0; if ($_.CreationDate) { $born = [long](($_.CreationDate.ToFileTimeUtc() - 116444736000000000) / 10000) }",
  "    ,@($_.ProcessId, $_.ParentProcessId, $_.Name, $_.CommandLine, $born) })",
  "  [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 3 $rows))",
  "}",
].join("\n");

const ANSWER_MS = 10_000;
/** After this many failures the processes stay without names: something on this machine does not allow it. */
const MAX_FAILURES = 2;

/** Starting PowerShell takes a good part of a second, asking one that runs a few hundredths, so one helper is kept while earwig runs. */
class ProcessLister {
  private helper: ChildProcess | undefined;
  private failures = 0;
  private current: Promise<Map<number, ProcRow>> | undefined;
  private following: Promise<Map<number, ProcRow>> | undefined;

  /** Empty when the processes cannot be listed. */
  list(): Promise<Map<number, ProcRow>> {
    // An answer under way may be about a moment ago, so everybody who asks meanwhile shares the one after it.
    if (this.current) return (this.following ??= this.current.then(() => ((this.following = undefined), this.list())));
    this.current = this.ask().finally(() => (this.current = undefined));
    return this.current;
  }

  private start(): ChildProcess {
    // Without a console of its own, the helper would be ended by the Ctrl-C that is meant for the command.
    const helper = spawn(systemTool("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", HELPER], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    helper.stdin?.on("error", () => {});
    helper.stdout?.setEncoding("utf8");
    return helper;
  }

  private async ask(): Promise<Map<number, ProcRow>> {
    if (this.failures >= MAX_FAILURES) return new Map();
    const helper = (this.helper ??= this.start());
    const parts = [helper, helper.stdin, helper.stdout] as unknown as Socket[];
    for (const part of parts) part.ref();
    try {
      return parseProcessList(await this.answer(helper));
    } catch {
      this.failures += 1;
      this.helper = undefined;
      helper.kill();
      return new Map();
    } finally {
      for (const part of parts) part.unref(); // It does not keep earwig from ending.
    }
  }

  private answer(helper: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
      const pieces: string[] = [];
      const done = (error?: Error) => {
        clearTimeout(timer);
        helper.stdout?.off("data", read);
        helper.off("error", done).off("exit", ended);
        if (error) reject(error);
        else resolve(pieces.join(""));
      };
      const ended = () => done(new Error("the helper has ended"));
      const read = (piece: string) => {
        pieces.push(piece);
        if (piece.includes("\n")) done();
      };
      const timer = setTimeout(() => done(new Error("no answer")), ANSWER_MS);
      helper.stdout?.on("data", read);
      helper.once("error", done).once("exit", ended);
      helper.stdin?.write("\n");
    });
  }
}

let lister: ProcessLister | undefined;

export const readWindowsTable = (): Promise<Map<number, ProcRow>> => (lister ??= new ProcessLister()).list();
