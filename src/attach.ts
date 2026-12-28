import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { TELEMETRY_OFF } from "./catalog.js";
import { claudeHome } from "./steps.js";
import { isRunning } from "./store.js";

/**
 * Claude Code takes environment variables from its settings files, also in the
 * desktop app and in an editor. `earwig attach` puts the proxy in there.
 */

/** What earwig sets for a command that it starts itself, and here writes into the settings. */
const VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY"];
/** Written only with --optout. Without it, those in the settings are the user's. */
const SWITCHES = Object.keys(TELEMETRY_OFF);
/** Marks the variables next to it as earwig's. Its value is a `Mark` as JSON. */
const MARK = "EARWIG_ATTACHED";
/** An open session notices a change of its settings within about a second. */
const SETTLE_MS = 2500;

type Env = Record<string, string | undefined>;
type Settings = Record<string, unknown> & { env?: Env };
interface Mark {
  pid: number;
  had?: Env;
  set?: Env;
  /** The file, or the folder it is in, did not exist. */
  made?: "file" | "folder";
}

class AttachError extends Error {}

/** The settings that hold for one folder and one user, and that git does not see. */
export const localSettings = (folder: string) => join(folder, ".claude", "settings.local.json");

/** For sessions in a git worktree, the local settings of the main checkout count more than those of their own folder. */
export function mainCheckout(folder: string): string {
  try {
    const git = resolve(folder, /^gitdir: (.+)$/m.exec(readFileSync(join(folder, ".git"), "utf8"))?.[1] ?? "");
    const common = resolve(git, readFileSync(join(git, "commondir"), "utf8").trim());
    return basename(common) === ".git" ? realpathSync(dirname(common)) : folder;
  } catch {
    return folder; // An ordinary checkout, a submodule, or not git at all.
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parse(text: string | undefined, file: string): Settings {
  if (!text?.trim()) return {};
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!isObject(settings) || (settings.env !== undefined && !isObject(settings.env))) throw new AttachError(`${file} is not a settings file that earwig can read. Nothing was changed.`);
  return settings as Settings;
}

const format = (settings: Settings) => `${JSON.stringify(settings, null, 2)}\n`;
export const isProxyVariable = (name: string) => VARIABLES.includes(name) || VARIABLES.includes(name.toUpperCase());
const pick = (env: Env, names: readonly string[]): Env => Object.fromEntries(names.flatMap((name) => (typeof env[name] === "string" ? [[name, env[name]]] : [])));
export const proxyFrom = (env: Env): Env => pick(env, VARIABLES);
/** The variables that are earwig's to change, given those it has set. */
const written = (set: Env = {}) => [...VARIABLES, ...SWITCHES.filter((name) => set[name] !== undefined)];

export function markIn(text: string | undefined, file = "The file"): Mark | undefined {
  const raw = parse(text, file).env?.[MARK];
  if (raw === undefined) return undefined;
  try {
    const mark = JSON.parse(raw) as unknown;
    if (isObject(mark) && typeof mark.pid === "number") return mark as unknown as Mark;
  } catch {
    // Somebody changed it. The variables are earwig's all the same.
  }
  return { pid: 0 };
}

/**
 * The settings with earwig's proxy in them. `env` is what earwig gives to a
 * command, with the switches only if they were asked for. `original` is what
 * the settings were, if earwig has written to them before and its mark is gone.
 */
export function attached(text: string | undefined, env: Env, pid: number, made?: Mark["made"], file?: string, original?: string): string {
  const settings = parse(text, file ?? "The file");
  const set = pick(env, [...VARIABLES, ...SWITCHES]);
  let had = pick(settings.env ?? {}, written(set));
  if (original !== undefined) {
    const before = parse(original, "The file").env ?? {};
    had = Object.fromEntries(Object.entries(had).flatMap(([name, value]) => (value !== set[name] ? [[name, value]] : before[name] !== undefined ? [[name, before[name]]] : [])));
  }
  const mark: Mark = { pid, ...(Object.keys(had).length ? { had } : {}), set, ...(made ? { made } : {}) };
  return format({ ...settings, env: { ...settings.env, ...set, [MARK]: JSON.stringify(mark) } });
}

/**
 * The first step back. An open session keeps a variable that has disappeared
 * from all its settings, but takes over an empty one. It returns to the value
 * of another settings file (`elsewhere`) only if there is none here.
 */
export function lettingGo(text: string, elsewhere: Env = {}): string {
  const settings = parse(text, "The file");
  const { had = {}, set } = markIn(text) ?? {};
  const env = { ...settings.env };
  for (const name of written(set)) {
    if (set && env[name] !== undefined && env[name] !== set[name]) continue; // Changed by the user, or by an earlier try.
    if (had[name] === undefined && elsewhere[name] !== undefined) delete env[name];
    else env[name] = had[name] ?? "";
  }
  return format({ ...settings, env });
}

/** The second step: the settings without anything of earwig's. What was changed in them meanwhile stays. Undefined when nothing is left of a file that earwig made. */
export function detached(text: string): string | undefined {
  const { env = {}, ...settings } = parse(text, "The file");
  const mark = markIn(text);
  const { had = {}, set } = mark ?? {};
  const ours = (name: string, value?: string) => name === MARK || (written(set).includes(name) && (!set || value === set[name] || value === (had[name] ?? "")));
  const restored = { ...had, ...Object.fromEntries(Object.entries(env).filter(([name, value]) => !ours(name, value))) };
  const result = { ...settings, ...(Object.keys(restored).length ? { env: restored } : {}) };
  return mark?.made && Object.keys(result).length === 0 ? undefined : format(result);
}

export function readSettings(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Changes a settings file in one step, so that nobody reads half of it.
 * `change` returns the new text, undefined to remove the file, or false to
 * leave it. The file next to it, with the new text, keeps a second earwig out,
 * but not Claude Code, so what that saves in the meantime is looked for.
 */
export function update(file: string, change: (text: string | undefined) => string | undefined | false): void {
  let target = file;
  let mode = 0o600;
  try {
    target = realpathSync(file); // It can be a link into somebody's dotfiles.
    mode = statSync(target).mode;
  } catch {
    // It does not exist yet.
  }
  const next = `${target}.earwig`;
  for (const since = Date.now(); ; pause(20)) {
    try {
      closeSync(openSync(next, "wx", mode));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() - since > 1000) rmSync(next, { force: true }); // This takes milliseconds, so its earwig is gone.
    }
  }
  try {
    for (const since = Date.now(); ; pause(20)) {
      const text = readSettings(target);
      // Emptied a moment ago: an editor is about to write the new text.
      if (text?.trim() === "" && Date.now() - statSync(target).mtimeMs < 1000) continue;
      const result = change(text);
      if (result === false) return;
      if (result !== undefined) writeFileSync(next, result);
      if (readSettings(target) !== text) continue;
      try {
        if (result === undefined) rmSync(target, { force: true });
        else renameSync(next, target);
        return;
      } catch (error) {
        // Windows refuses while somebody has the file open, which does not take long.
        if (process.platform !== "win32" || Date.now() - since > 5000) throw error;
      }
    }
  } finally {
    rmSync(next, { force: true });
  }
}

/** False once the settings are no longer those of the earwig with this process id. */
export function holds(file: string, pid: number): boolean {
  try {
    return markIn(readSettings(file))?.pid === pid;
  } catch {
    return true; // Somebody is writing it, or has made a mistake in it.
  }
}

/** The process that is attached there now, if it still runs. */
export function attachedBy(file: string): number | undefined {
  const pid = markIn(readSettings(file), file)?.pid;
  return pid && isRunning({ pid }) ? pid : undefined;
}

/** Puts the proxy of `env` into the settings. Returns what they were. For `original`, see `attached`. */
export function attach(file: string, env: Env, pid: number, original?: string): string | undefined {
  const madeFolder = mkdirSync(dirname(file), { recursive: true }) !== undefined;
  let found: string | undefined;
  update(file, (text) => {
    if (text !== undefined && markIn(text, file)) throw new AttachError(`another earwig has just attached to ${dirname(dirname(file))}`);
    found = text;
    return attached(text, env, pid, text !== undefined ? undefined : madeFolder ? "folder" : "file", file, original);
  });
  return found;
}

/** Takes the proxy out again, in the two steps that open sessions need. `original` is put back to the letter if nothing else has changed. */
export async function release(file: string, pid: number, original?: string, settleMs = SETTLE_MS): Promise<void> {
  // Another earwig may have attached in the meantime. Its settings are left to it.
  const ours = (text: string | undefined): text is string => text !== undefined && markIn(text, file)?.pid === pid;
  if (!ours(readSettings(file))) return;
  const elsewhere = fromSettings(otherSettings(dirname(dirname(file))), [...VARIABLES, ...SWITCHES]);
  update(file, (text) => ours(text) && lettingGo(text, elsewhere));
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  let made: Mark["made"];
  update(file, (text) => {
    if (!ours(text)) return false;
    made = markIn(text)?.made;
    const result = detached(text);
    return result !== undefined && original?.trim() && isDeepStrictEqual(JSON.parse(original), JSON.parse(result)) ? original : result;
  });
  try {
    if (made === "folder") rmdirSync(dirname(file));
  } catch {
    // Somebody has put something in it.
  }
}

/**
 * `release` that tries again, as somebody may be writing the file. If its mark
 * is gone, because the file was deleted, an older copy put back or the mark
 * taken out, it attaches once more first, so that open sessions see the proxy go.
 */
export async function releaseSurely(file: string, env: Env, pid: number, original?: string, settleMs = SETTLE_MS): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      if (markIn(readSettings(file), file) === undefined) original = attach(file, env, pid, original ?? "");
      return await release(file, pid, original, settleMs);
    } catch (error) {
      if (tries === 5) throw new AttachError(`${(error as Error).message} So earwig's proxy is still in there. Once the file can be read again, run \`earwig detach\` in ${dirname(dirname(file))}, or Claude Code finds nobody at the address.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/** The settings files that count for a folder besides its local ones, the more important ones last. */
const otherSettings = (folder: string) => [join(claudeHome(process.env), "settings.json"), join(folder, ".claude", "settings.json")];

/** Whether these name a proxy, and not only exceptions from one. */
export const namesProxy = (env: Env) => Object.keys(env).some((name) => /^(https?|all)_proxy$/i.test(name));

export const allSettings = (folder: string) => [...new Set([...otherSettings(folder), localSettings(folder), localSettings(mainCheckout(folder))])];

/** Proxy variables that these settings files set; a later file wins. Those of an attached earwig do not count. */
export const proxyFromSettings = (files: readonly string[]): Env => fromSettings(files, VARIABLES);

function fromSettings(files: readonly string[], names: readonly string[]): Env {
  const found: Env = {};
  for (const file of files) {
    try {
      const text = readSettings(file);
      Object.assign(found, pick(parse(text !== undefined && markIn(text) ? detached(text) : text, file).env ?? {}, names));
    } catch {
      // Not a settings file that Claude Code could read either.
    }
  }
  return found;
}
