#!/usr/bin/env node
import { realpathSync, statSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { allSettings, attachedBy, holds, isProxyVariable, localSettings, mainCheckout, markIn, namesProxy, proxyFrom, proxyFromSettings, readSettings, release } from "./attach.js";
import { programName } from "./attribution.js";
import { goesByVariable, loadBundledCatalog, loadBundledOptOuts, matchHost, TELEMETRY_OFF } from "./catalog.js";
import { diffSessions, renderDiff } from "./diff.js";
import { directScanSupported } from "./direct.js";
import { fenceSupported } from "./fence.js";
import { hostWithin, isLoopbackHost } from "./host.js";
import { renderHtml } from "./html.js";
import { LOCKFILE_NAME, LockError, type LockFile, mergeIntoLock, readLock, writeLock } from "./lock.js";
import { ruleProblem } from "./policy.js";
import { CATEGORY_LABELS, formatBytes, formatCounted, leftRunningNote, renderReport } from "./report.js";
import { CommandNotStarted, type RunOptions, type RunResult, earwigVersion, runWrapped } from "./run.js";
import { isRunning, listSessionIds, printable, readSession, readSessionHeader, resolveSessionFile, sessionsDir } from "./store.js";
import { type SessionSummary, summarize } from "./summary.js";
import { loadSteps, stepsNote } from "./steps.js";
import { renderTrace, traceFile } from "./trace.js";
import { renderTraceHtml } from "./trace-html.js";
import { CATEGORIES } from "./types.js";
import { LiveLines, watchSessions } from "./watch.js";

const HELP = `earwig - see every host your coding agent talks to

Usage
  earwig [options] [--] <command> [args...]   run a command and report its network egress
  earwig attach [folder] [options]            do the same for Claude Code sessions in a folder that are not started
                                              here: in the desktop app, in an editor. Until Ctrl-C
  earwig detach [folder]                      clean up after an attached earwig that was cut off
  earwig report [session] [--json[=<file>]] [--html <file>]
  earwig diff [older] [newer] [--json[=<file>]]
                                              what changed between two sessions
  earwig trace <file> [--json[=<file>]] [--html <file>]
                                              which agent sessions read a file, and how much of it a model was given
  earwig lock [session] [--dry-run]           record a session's hosts in earwig.lock
  earwig watch                                follow running sessions live, from another terminal
  earwig sessions [--all]                     list recorded sessions (the newest 30 unless --all)
  earwig explain <host>                       show what the catalog knows about a host
  earwig optouts [tool]                       list vendor-documented switches for telemetry, updates, ...

Options for running a command
  --block <rule>       refuse a category or host pattern; repeat or comma-separate
  --allow <rule>       always let a category or host pattern through
  --optout telemetry   tell the command to send no telemetry, also none to the host of its model. For programs that go
                       by DISABLE_TELEMETRY or DO_NOT_TRACK, such as Claude Code and gh; not Codex
  --frozen             refuse every host that is not in earwig.lock
  --enforce            have the system refuse connections to other machines that do not go through earwig (macOS, Linux)
  --fail-on-new        exit with status 3 if the command succeeded but tried a host outside earwig.lock
  --fail-on-direct     exit with status 3 if the command succeeded but a connection went around earwig
  --lockfile <path>    lockfile to use (default: ./${LOCKFILE_NAME})
  --json               print the report as JSON on stderr instead of a table
  --json=<file>        write the report as JSON to a file; use this when the command prints to stderr too
  --html <file>        also write the report as a web page
  --quiet, -q          do not print a report when the command exits
  --no-attribution     skip finding which process opened each connection (with attach, this includes --no-direct-scan)
  --no-direct-scan     skip looking for connections that go around earwig
  --proxy-localhost    also route loopback traffic through earwig

Rules are a host (api.example.com), a wildcard (*.example.com), * for every
host, or a category:
  ${CATEGORIES.join(", ")}

Exit status is the command's own, 128+n if signal n ended it, 127 if it was not
found, 126 if it could not be run, 2 for a wrong option, or 3 as described above.

Examples
  earwig claude
  earwig --block telemetry,error-reporting -- codex
  earwig lock && earwig --frozen -- claude -p "run the tests"

earwig never decrypts traffic. It records host names, byte counts and the
process that opened each connection, in ~/.earwig/sessions on this machine.
`;

class UsageError extends Error {}
class HelpRequest extends Error {}

interface Flags {
  block: string[];
  allow: string[];
  frozen: boolean;
  failOnNew: boolean;
  failOnDirect: boolean;
  lockfile: string;
  /** With --lockfile, a problem with the file is an error and not only a warning. */
  lockfileGiven: boolean;
  json: boolean;
  jsonFile?: string;
  quiet: boolean;
  attribution: boolean;
  directScan: boolean;
  proxyLocalhost: boolean;
  enforce: boolean;
  telemetryOff: boolean;
  html?: string;
  dryRun: boolean;
  rest: string[];
}

const RUN_OPTIONS = ["--block", "--allow", "--frozen", "--fail-on-new", "--fail-on-direct", "--lockfile", "--json", "--html", "--quiet", "-q", "--no-attribution", "--no-direct-scan", "--proxy-localhost", "--enforce", "--optout"];
const VALUE_OPTIONS = new Set(["--block", "--allow", "--lockfile", "--html", "--optout"]);

/** Parses options up to the first non-option token; everything after it is left untouched. */
function parseFlags(argv: string[], allowed: readonly string[], context = "when running a command"): Flags {
  const flags: Flags = {
    block: [],
    allow: [],
    frozen: false,
    failOnNew: false,
    failOnDirect: false,
    lockfile: resolve(LOCKFILE_NAME),
    lockfileGiven: false,
    json: false,
    quiet: false,
    attribution: true,
    directScan: true,
    proxyLocalhost: false,
    enforce: false,
    telemetryOff: false,
    dryRun: false,
    rest: [],
  };
  let i = 0;
  const value = (name: string, inline: string | undefined): string => {
    const given = inline ?? argv[++i];
    if (!given?.trim() || (inline === undefined && given === "--")) throw new UsageError(`${name} needs a value`);
    return given;
  };
  const rules = (name: string, text: string) => {
    const list = text.split(",").map((s) => s.trim()).filter(Boolean);
    for (const rule of list) {
      const problem = ruleProblem(rule);
      if (problem) throw new UsageError(`${name} ${rule}: ${problem}`);
    }
    return list;
  };
  for (; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token === "--") {
      i++;
      break;
    }
    if (!token.startsWith("-")) break;
    const eq = token.indexOf("=");
    const name = eq > 0 ? token.slice(0, eq) : token;
    const inline = eq > 0 ? token.slice(eq + 1) : undefined;
    if (name === "--help" || name === "-h") throw new HelpRequest();
    if (!allowed.includes(name)) throw new UsageError([...RUN_OPTIONS, "--dry-run"].includes(name) ? `${name} has no effect ${context}` : `unknown option ${name}`);
    if (inline !== undefined && !VALUE_OPTIONS.has(name) && name !== "--json") throw new UsageError(`${name} takes no value`);
    switch (name) {
      case "--block":
        flags.block.push(...rules(name, value(name, inline)));
        break;
      case "--allow":
        flags.allow.push(...rules(name, value(name, inline)));
        break;
      case "--optout": {
        const what = value(name, inline).trim();
        if (what !== "telemetry") throw new UsageError(`--optout ${what}: telemetry is the only thing earwig can have programs turn off. \`earwig optouts\` lists their other switches`);
        flags.telemetryOff = true;
        break;
      }
      case "--lockfile":
        flags.lockfile = resolve(value(name, inline));
        flags.lockfileGiven = true;
        break;
      case "--html":
        flags.html = resolve(value(name, inline));
        break;
      case "--frozen":
        flags.frozen = true;
        break;
      case "--fail-on-direct":
        flags.failOnDirect = true;
        break;
      case "--fail-on-new":
        flags.failOnNew = true;
        break;
      case "--json":
        if (inline === undefined) flags.json = true;
        else flags.jsonFile = resolve(value(name, inline));
        break;
      case "--quiet":
      case "-q":
        flags.quiet = true;
        break;
      case "--no-direct-scan":
        flags.directScan = false;
        break;
      case "--no-attribution":
        flags.attribution = false;
        break;
      case "--proxy-localhost":
        flags.proxyLocalhost = true;
        break;
      case "--enforce":
        flags.enforce = true;
        break;
      case "--dry-run":
        flags.dryRun = true;
        break;
      default:
        throw new UsageError(`unknown option ${name}`);
    }
  }
  flags.rest = argv.slice(i);
  return flags;
}

/** With a subcommand, options may come before or after the positional arguments. */
function parseSubcommandFlags(name: string, argv: string[], allowed: readonly string[], maxPositional: number): Flags {
  const positional: string[] = [];
  const optionTokens: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("-")) {
      optionTokens.push(token);
      if (VALUE_OPTIONS.has(token) && argv[i + 1] !== undefined) optionTokens.push(argv[++i] as string);
    } else positional.push(token);
  }
  const flags = parseFlags(optionTokens, allowed, `with \`earwig ${name}\``);
  if (positional.length > maxPositional) throw new UsageError(`${name} takes ${maxPositional === 0 ? "no arguments" : `at most ${maxPositional === 1 ? "one argument" : `${maxPositional} arguments`}`}, not also ${positional[maxPositional]}`);
  flags.rest = positional;
  return flags;
}

const tell = (message: string) => process.stderr.write(`earwig: ${message.split("\n").map(printable).join("\n")}\n`);

function lockChecker(flags: Flags): ((host: string) => boolean) | undefined {
  let lock: LockFile | undefined;
  try {
    lock = readLock(flags.lockfile);
  } catch (error) {
    if (!(error instanceof LockError) || flags.lockfileGiven) throw error;
    tell(`${error.message} The report goes on without it, so no host is marked as new.`);
  }
  if (!lock && flags.lockfileGiven) throw new LockError(`${flags.lockfile} does not exist`);
  if (!lock) return undefined;
  const patterns = Object.keys(lock.hosts);
  return (host) => patterns.some((pattern) => matchHost(pattern, host));
}

/** `format` changes when a field is removed or changes its meaning. */
function toJson(content: object): string {
  return JSON.stringify({ format: 1, ...content }, null, 2) + "\n";
}

/** What the --fail-on options found. Any reason turns a command's success into status 3. */
function failures(flags: Flags, summary: SessionSummary): string[] {
  const reasons: string[] = [];
  const few = (names: string[]) => (names.length > 5 ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more` : names.join(", "));
  if (flags.failOnNew && summary.totals.newHosts > 0) {
    reasons.push(`--fail-on-new: not in ${flags.lockfile}: ${few(summary.hosts.filter((h) => h.locked === false).map((h) => h.host))}`);
  }
  if (flags.failOnDirect) {
    if (summary.direct.length > 0) reasons.push(`--fail-on-direct: connections went around earwig: ${few(summary.direct.map((d) => (d.remote.includes(":") ? `[${d.remote}]:${d.port}` : `${d.remote}:${d.port}`)))}`);
    else if (summary.directLooks?.done === 0 && summary.directLooks.failed > 0) reasons.push("--fail-on-direct: earwig could not look for connections around it, because the system tools it asks (ps, netstat, lsof) failed");
  }
  return reasons;
}

const SUBCOMMANDS = ["attach", "detach", "report", "diff", "trace", "lock", "watch", "sessions", "explain", "optouts"];

/** What was probably meant by a command that does not exist. */
function notFoundHint(argv: readonly string[], command: readonly string[]): string {
  const [program = ""] = command;
  if (SUBCOMMANDS.includes(program)) return `. earwig's own commands come before any option: earwig ${program}`;
  if (argv[argv.length - command.length - 1] === "--json") return `. To write the report to a file, use --json=${program}`;
  return "";
}

function sessionFor(name: string | undefined, flags: Flags): string {
  try {
    return resolveSessionFile(name);
  } catch (error) {
    // Session names have no dot in them; file names usually do.
    if (flags.json && name?.includes(".")) throw new Error(`${(error as Error).message}. To write to a file, use --json=${name}`);
    throw error;
  }
}

/** earwig ends by these signals too when they ended the command. Others can write a core dump, which would be earwig's. */
const PASSED_ON: readonly (NodeJS.Signals | undefined)[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Claude Code ignores the proxy in its settings when its environment names one.
 * Under earwig it does, so earwig goes through that proxy in its place.
 */
function envForRun([program = ""]: string[]): NodeJS.ProcessEnv {
  if (programName(program) !== "claude" || namesProxy(proxyFrom(process.env))) return process.env;
  return { ...proxyFromSettings(allSettings(process.cwd())), ...process.env };
}

async function commandRun(argv: string[]): Promise<number | NodeJS.Signals> {
  const flags = parseFlags(argv, RUN_OPTIONS);
  if (flags.rest.length === 0) throw new UsageError("no command given");
  if (flags.failOnDirect && !flags.directScan) throw new UsageError("--fail-on-direct cannot work with --no-direct-scan, which turns off what it checks");
  if (flags.failOnDirect && !directScanSupported()) throw new UsageError(`--fail-on-direct is not available on ${process.platform}: earwig cannot look for direct connections there`);
  if (flags.enforce && !fenceSupported()) throw new UsageError(process.platform === "win32" ? "--enforce is not available on Windows, where only an administrator can set up such a fence. It works inside WSL 2. Without it, --block and --frozen still hold for programs that use the proxy, and --fail-on-direct tells when one did not" : `--enforce is not available on ${process.platform}`);
  return runAndReport(flags, { command: flags.rest, env: envForRun(flags.rest) }).catch((error: unknown) => {
    if (error instanceof CommandNotStarted && error.exitCode === 127) error.message += notFoundHint(argv, flags.rest);
    throw error;
  });
}

/** What --optout takes along in this program, or that it does nothing there. */
function optOutWarning(program: string): string | undefined {
  if (program === "claude") return "with telemetry off, Claude Code also leaves out some features, such as /ship and skills from MCP servers. `earwig optouts claude` says where they are listed.";
  const rows = loadBundledOptOuts().filter(({ tool, what }) => what.startsWith("telemetry") && tool.toLowerCase().split(/\W+/).includes(program.toLowerCase()));
  if (!rows[0] || rows.some(goesByVariable)) return undefined;
  return `--optout telemetry sets ${Object.keys(TELEMETRY_OFF).join(" and ")}, and ${rows[0].tool} is not known to go by either. \`earwig optouts ${program}\` lists its own switch.`;
}

async function runAndReport(flags: Flags, how: Pick<RunOptions, "command" | "env" | "attachedTo" | "onEvent">, after?: (result: RunResult, warn: (message: string) => void) => Promise<void>): Promise<number | NodeJS.Signals> {
  const warnings: string[] = [];
  // JSON on stderr has to stand alone, so there the warnings are only inside it.
  const warn = (message: string) => {
    warnings.push(message);
    if (!flags.json) tell(message);
  };
  const side = flags.telemetryOff ? optOutWarning(how.attachedTo === undefined ? programName(how.command[0] ?? "") : "claude") : undefined;
  if (side) warn(side);
  const result = await runWrapped({
    block: flags.block,
    allow: flags.allow,
    frozen: flags.frozen,
    lockfile: flags.lockfile,
    requireLock: flags.failOnNew,
    strictLock: flags.lockfileGiven,
    attribution: flags.attribution,
    directScan: flags.directScan,
    proxyLocalhost: flags.proxyLocalhost,
    enforce: flags.enforce,
    telemetryOff: flags.telemetryOff,
    warn,
    ...how,
  });
  await after?.(result, warn);
  const { summary } = result;
  // Reading the agent's record takes a moment, so it is read only when it is shown.
  const steps = flags.html || (!flags.json && !flags.quiet) ? await loadSteps(result.session) : [];
  if (!flags.json && !flags.quiet) process.stderr.write(renderReport(summary, { color: useColor(process.stderr), width: outputWidth(process.stderr), steps: stepsNote(steps) }));
  const left = leftRunningNote(summary);
  if (left && flags.quiet) warn(left);
  const reasons = failures(flags, summary);
  const looks = summary.directLooks;
  if (flags.failOnDirect && reasons.length === 0 && looks) {
    if (looks.done === 0) warn("--fail-on-direct: the command ended before earwig first looked for direct connections, so nothing was checked");
    else if (looks.failed > 0) warn(`--fail-on-direct: ${looks.failed} of ${looks.done + looks.failed} looks for direct connections failed, so one may have been missed`);
  }
  const json = () => toJson({ ...summary, failures: reasons, warnings });
  let exitCode = result.exitCode;
  try {
    if (flags.jsonFile) writeFileSync(flags.jsonFile, json());
    if (flags.html) writeFileSync(flags.html, renderHtml(result.session, summary, steps));
  } catch (error) {
    // The command has run; its own status is worth more than this one.
    warn(`could not write the report: ${(error as Error).message}. \`earwig report\` can write it again.`);
    exitCode ||= 1;
  }
  if (flags.json) process.stderr.write(json());
  if (result.signal && PASSED_ON.includes(result.signal) && process.platform !== "win32") return result.signal;
  if (exitCode !== 0 || reasons.length === 0) return exitCode;
  // Said even with --quiet: a status that the command did not produce needs an explanation.
  if (!flags.json) for (const reason of reasons) tell(reason);
  return 3;
}

const ATTACH_OPTIONS = ["--block", "--allow", "--frozen", "--lockfile", "--json", "--html", "--quiet", "-q", "--no-attribution", "--no-direct-scan", "--optout"];
const KEEPER = fileURLToPath(new URL("./attach-keeper.js", import.meta.url));

function folderFrom(given: string | undefined): string {
  const folder = resolve(given ?? ".");
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${folder} is not a folder`);
  return realpathSync(folder);
}

/** What earwig itself goes through: the proxy that sessions in this folder would use without it. */
function envForAttach(folder: string): NodeJS.ProcessEnv {
  const settings = proxyFromSettings(allSettings(folder));
  // This terminal's variables count only when the settings name no proxy: its NO_PROXY belongs to its own proxy.
  const proxy = namesProxy(settings) ? settings : { ...proxyFrom(process.env), ...settings };
  // On Windows, names that differ only in capitals are one variable. The switches of this terminal are not for the settings either.
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !isProxyVariable(name) && !(name.toUpperCase() in TELEMETRY_OFF))), ...proxy };
}

async function commandAttach(argv: string[]): Promise<number | NodeJS.Signals> {
  const flags = parseSubcommandFlags("attach", argv, ATTACH_OPTIONS, 1);
  const given = folderFrom(flags.rest[0]);
  const folder = mainCheckout(given);
  if (!flags.lockfileGiven) flags.lockfile = join(given, LOCKFILE_NAME);
  const file = localSettings(folder);
  const mark = markIn(readSettings(file), file);
  const other = attachedBy(file);
  if (other) {
    throw new Error(`another earwig (process ${other}) is attached to ${folder}. To start again, with other options for one, press Ctrl-C in the terminal where it runs. \`earwig detach\` cleans up if there is none.`);
  }
  // An earwig that was cut off has left its settings behind.
  if (mark) await release(file, mark.pid);
  const loud = !flags.quiet && !flags.json;
  const live = new LiveLines(useColor(process.stderr));
  const worktree = folder !== given;
  // The keeper prints this once the settings are written.
  const welcome = `earwig: attached to ${printable(folder)}${worktree ? ", the main checkout of this worktree, whose settings count for both" : ""}
Claude Code sessions in this folder${worktree ? " and its worktrees" : ""} now go through earwig: in the desktop app, in an editor, in any terminal.
Open ones join with their next message. Ctrl-C detaches and prints the report.\n`;
  if (loud) process.once("SIGINT", () => tell("detaching. Open sessions need a few seconds to notice."));
  return runAndReport(
    flags,
    {
      command: [process.execPath, KEEPER, file, String(process.pid), "first", loud ? welcome : ""],
      env: envForAttach(given),
      attachedTo: folder,
      onEvent: (event) => {
        // The report comes at the end, and counts better.
        if (loud && event.type !== "end") for (const line of live.add(event)) process.stderr.write(`${line}\n`);
      },
    },
    async ({ session, exitCode }, warn) => {
      await release(file, process.pid).catch((error: Error) => warn(error.message)); // Only if the keeper could not do it.
      if (session.opens.length === 0 && exitCode === 0) warn("no connection came through. Sessions join that are opened in exactly this folder, and were not started with proxy variables of their own.");
      // If the settings could not be put back, a warning has said so.
      const over = holds(file, process.pid) ? [] : [...(session.opens.some(({ action }) => action === "block") ? ["nothing is blocked any more"] : []), ...(flags.telemetryOff ? ["the settings say about telemetry what they said before"] : [])];
      if (over.length) warn(`${over.join(", and ")}. To turn something off for good, use the program's own switch: \`earwig optouts claude\`.`);
      // The environment of a running program cannot be changed from outside.
      const left = new Set<string>();
      for (const { proc } of session.opens) if (proc && proc.chain.length > 1 && isRunning({ pid: proc.pid })) left.add(proc.label);
      if (left.size) warn(`${[...left].join(", ")}: started while earwig was attached, and still looking for it. Start those sessions again to give their MCP servers the network back.`);
    },
  );
}

async function commandDetach(argv: string[]): Promise<number> {
  const folder = mainCheckout(folderFrom(parseSubcommandFlags("detach", argv, [], 1).rest[0]));
  const file = localSettings(folder);
  const mark = markIn(readSettings(file), file);
  if (!mark) {
    process.stdout.write(`earwig is not attached to ${folder}\n`);
    return 0;
  }
  await release(file, mark.pid);
  process.stdout.write(`detached from ${folder}. Its Claude Code sessions connect directly again.\n`);
  return 0;
}

/** The terminal's width, else COLUMNS. With neither, nothing is cut: a shortened host name cannot be searched for. */
function outputWidth(stream: NodeJS.WriteStream): number {
  const fromEnv = Number(process.env.COLUMNS);
  return stream.columns ?? (Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : Infinity);
}

function useColor(stream: NodeJS.WriteStream): boolean {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return Boolean(stream.isTTY);
}

async function commandReport(argv: string[]): Promise<number> {
  const flags = parseSubcommandFlags("report", argv, ["--json", "--html", "--lockfile"], 1);
  const session = readSession(sessionFor(flags.rest[0], flags));
  const summary = summarize(session, lockChecker(flags));
  const steps = flags.html || !(flags.json || flags.jsonFile) ? await loadSteps(session) : [];
  if (flags.html) writeFileSync(flags.html, renderHtml(session, summary, steps));
  if (flags.jsonFile) writeFileSync(flags.jsonFile, toJson(summary));
  for (const written of [flags.html, flags.jsonFile]) if (written) process.stdout.write(`wrote ${written}\n`);
  if (flags.html || flags.jsonFile) return 0;
  if (flags.json) process.stdout.write(toJson(summary));
  else process.stdout.write(renderReport(summary, { color: useColor(process.stdout), width: outputWidth(process.stdout), steps: stepsNote(steps) }));
  return 0;
}

/** Compares with the newest session unless two are named. With none named, the other is the last finished one before it that wrapped a program of the same name. */
function commandDiff(argv: string[]): number {
  const flags = parseSubcommandFlags("diff", argv, ["--json"], 2);
  const [first, second] = flags.rest;
  const afterFile = sessionFor(second, flags);
  let beforeFile: string | undefined;
  if (first !== undefined) {
    beforeFile = sessionFor(first, flags);
    if (beforeFile === afterFile) throw new Error(second === undefined ? `"${first}" is the newest session; name an older one to compare it with` : "both names resolve to the same session");
  } else {
    const command = readSessionHeader(afterFile)?.command;
    const earlier = listSessionIds().map((id) => join(sessionsDir(), `${id}.jsonl`)).filter((file) => file !== afterFile);
    // A recording with no end (still running, or cut short) is no baseline.
    const finished = (file: string) => {
      try {
        return readSession(file).end !== undefined;
      } catch {
        return false;
      }
    };
    beforeFile = earlier.reverse().find((file) => readSessionHeader(file)?.command === command && finished(file));
    if (!beforeFile) throw new Error(`no earlier finished session of \`${command ?? "that command"}\` to compare with. \`earwig sessions\` lists what is recorded; \`earwig diff <older> <newer>\` compares any two.`);
  }
  const diff = diffSessions(summarize(readSession(beforeFile)), summarize(readSession(afterFile)));
  if (flags.jsonFile) {
    writeFileSync(flags.jsonFile, toJson(diff));
    process.stdout.write(`wrote ${flags.jsonFile}\n`);
  } else if (flags.json) process.stdout.write(toJson(diff));
  else process.stdout.write(renderDiff(diff, { color: useColor(process.stdout), width: outputWidth(process.stdout) }));
  return 0;
}

async function commandTrace(argv: string[]): Promise<number> {
  const flags = parseSubcommandFlags("trace", argv, ["--json", "--html"], 1);
  const [file] = flags.rest;
  if (!file) throw new UsageError("trace needs a file");
  const trace = await traceFile(file, {
    // Years of records take a while; say so instead of looking stuck.
    onSearch: ({ bytes }) => bytes > 4e9 && process.stderr.isTTY && tell(`searching ${formatBytes(bytes)} of agent records …`),
  });
  if (flags.html) writeFileSync(flags.html, renderTraceHtml(trace));
  if (flags.jsonFile) writeFileSync(flags.jsonFile, toJson(trace));
  for (const written of [flags.html, flags.jsonFile]) if (written) process.stdout.write(`wrote ${written}\n`);
  if (flags.html || flags.jsonFile) return 0;
  process.stdout.write(flags.json ? toJson(trace) : renderTrace(trace, { color: useColor(process.stdout), width: outputWidth(process.stdout) }));
  return 0;
}

function commandLock(argv: string[]): number {
  const flags = parseSubcommandFlags("lock", argv, ["--lockfile", "--dry-run"], 1);
  const session = readSession(resolveSessionFile(flags.rest[0]));
  const summary = summarize(session);
  const existing = readLock(flags.lockfile);
  // Loopback is let through without an entry, unless the session treated it as any other host.
  const { lock, added } = mergeIntoLock(existing, summary.hosts.filter((h) => session.header.proxyLocalhost || !isLoopbackHost(h.host)));
  if (!summary.finished) tell(`session ${summary.id} has no end: it is still running, or was cut short. Only the hosts reached so far are used.`);
  // A session that reached nothing gives an empty lockfile, which makes `--frozen` refuse every host that `--allow` does not name.
  if (added.length === 0 && existing) {
    process.stdout.write(`Nothing to add: ${flags.lockfile} already covers every host that session ${summary.id} reached. Blocked and unreachable hosts are never added.\n`);
    return 0;
  }
  for (const host of added) process.stdout.write(`  + ${host}  (${lock.hosts[host]})\n`);
  if (flags.dryRun) {
    process.stdout.write(`dry run: ${added.length} ${added.length === 1 ? "host" : "hosts"} would be added to ${flags.lockfile}\n`);
    return 0;
  }
  writeLock(flags.lockfile, lock);
  const listed = Object.keys(lock.hosts).length;
  process.stdout.write(`${existing ? "updated" : "created"} ${flags.lockfile} (${listed} ${listed === 1 ? "host" : "hosts"})\n`);
  return 0;
}

const SESSIONS_SHOWN = 30;

function commandSessions(argv: string[]): number {
  parseSubcommandFlags("sessions", argv.filter((token) => token !== "--all"), [], 0);
  const ids = listSessionIds();
  if (ids.length === 0) {
    process.stdout.write(`no sessions recorded yet in ${sessionsDir()}\n`);
    return 0;
  }
  const shown = argv.includes("--all") ? ids : ids.slice(-SESSIONS_SHOWN);
  if (shown.length < ids.length) process.stdout.write(`(${ids.length - shown.length} older sessions not shown; \`earwig sessions --all\` lists every one)\n`);
  for (const id of shown) {
    try {
      const session = readSession(join(sessionsDir(), `${id}.jsonl`));
      const summary = summarize(session);
      const { hosts, up, pending, conns } = summary.totals;
      const state = summary.finished ? "" : isRunning(session.header) ? "  (still running)" : "  (cut short)";
      process.stdout.write(`${printable(id)}  ${summary.command.padEnd(14)} ${String(hosts).padStart(3)} ${hosts === 1 ? "host " : "hosts"}  ${formatCounted(up, pending, conns).padStart(10)} sent${state}\n`);
    } catch {
      process.stdout.write(`${printable(id)}  (unreadable)\n`);
    }
  }
  return 0;
}

function commandExplain(argv: string[]): number {
  const [given] = parseSubcommandFlags("explain", argv, [], 1).rest;
  if (!given) throw new UsageError("explain needs a host name");
  // A URL or `host:port` will do as well.
  const host = hostWithin(given);
  if (!host) throw new UsageError(`${given} is not a host name`);
  const entry = loadBundledCatalog().find(host);
  if (!entry) {
    process.stdout.write(`${host}: not in the catalog. earwig makes no claim about what this host is for.\n`);
    return 0;
  }
  process.stdout.write(`${host}\n  owner     ${entry.owner}\n  category  ${CATEGORY_LABELS[entry.category]} (${entry.category})\n`);
  if (entry.alsoCarries) process.stdout.write(`  also      ${entry.alsoCarries.map((category) => CATEGORY_LABELS[category]).join(", ")}\n`);
  if (entry.pattern !== host) process.stdout.write(`  matched   ${entry.pattern}\n`);
  if (entry.note) process.stdout.write(`  note      ${entry.note}\n`);
  for (const source of [entry.source, ...(entry.moreSources ?? [])]) if (source) process.stdout.write(`  source    ${source}\n`);
  if (entry.confidence) process.stdout.write(`  evidence  ${entry.confidence} confidence: the note says what the source does and does not state\n`);
  return 0;
}

function commandOptOuts(argv: string[]): number {
  const filter = parseSubcommandFlags("optouts", argv, [], 1).rest[0]?.toLowerCase();
  const rows = loadBundledOptOuts().filter((row) => !filter || row.tool.toLowerCase().includes(filter));
  if (rows.length === 0) {
    process.stdout.write(`no documented switches on file for "${filter}". That does not mean none exist.\n`);
    return 0;
  }
  let tool = "";
  for (const row of rows) {
    if (row.tool !== tool) {
      tool = row.tool;
      process.stdout.write(`\n${tool}\n`);
    }
    process.stdout.write(`  ${row.what}\n    ${row.how}\n${[row.source, ...(row.moreSources ?? [])].map((source) => `    ${source}\n`).join("")}`);
  }
  process.stdout.write("\nThese come from each vendor's own documentation; check the linked page for your version.\n");
  return 0;
}

/** Resolves to the exit status, or to the signal that ended the wrapped command. */
async function main(argv: string[]): Promise<number | NodeJS.Signals> {
  const [first, ...rest] = argv;
  switch (first) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    case "--version":
    case "-V":
      process.stdout.write(earwigVersion() + "\n");
      return 0;
    case "attach":
      return commandAttach(rest);
    case "detach":
      return commandDetach(rest);
    case "report":
      return commandReport(rest);
    case "diff":
      return commandDiff(rest);
    case "trace":
      return commandTrace(rest);
    case "lock":
      return commandLock(rest);
    case "sessions":
      return commandSessions(rest);
    case "explain":
      return commandExplain(rest);
    case "optouts":
      return commandOptOuts(rest);
    case "watch":
      parseSubcommandFlags("watch", rest, [], 0);
      return watchSessions(sessionsDir(), (text) => process.stdout.write(text), useColor(process.stdout));
    case "run":
      return commandRun(rest);
    default:
      return commandRun(argv);
  }
}

// `earwig optouts | head -1` closes the pipe early. That is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit();
});
// The window may have been closed. The command and its connections go on.
process.stderr.on("error", () => {});

main(process.argv.slice(2)).then(
  async (code) => {
    if (typeof code === "number") {
      process.exitCode = code;
      return;
    }
    // A shell stops its script on Ctrl-C only if the signal ended the program. Status 130 lets the script go on.
    process.exitCode = 128 + osConstants.signals[code];
    // Waits for stderr only: earwig has written nothing to stdout, and in `earwig … | cat` its reader is gone by now.
    await new Promise((written) => process.stderr.write("", written));
    process.kill(process.pid, code);
  },
  (error: Error) => {
    if (error instanceof HelpRequest) {
      process.stdout.write(HELP);
      return;
    }
    tell(error.message);
    if (error instanceof UsageError) process.stderr.write("Run `earwig --help` for usage.\n");
    process.exitCode = error instanceof UsageError ? 2 : error instanceof CommandNotStarted ? error.exitCode : 1;
  },
);
