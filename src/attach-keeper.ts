import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { attach, holds, releaseSurely } from "./attach.js";

/**
 * The command that `earwig attach` wraps. It writes the proxy from its
 * environment into the settings and takes it out on Ctrl-C. It is a process of
 * its own so that a killed earwig does not leave sessions cut off.
 */
const [file = "", pid, role, welcome] = process.argv.slice(2);
const earwig = Number(pid);
const runs = () => {
  try {
    process.kill(earwig, 0);
    return true;
  } catch {
    return false;
  }
};
let wake = () => {};
const pause = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 500);
    wake = resolve;
  });

/** When earwig is killed, Windows also ends the processes it started, but not those that these started. Resolves to a function that tells the second keeper that the settings are written, and what they were. */
async function startSecondKeeper(): Promise<(original: string | undefined) => void> {
  const second = spawn(process.execPath, [fileURLToPath(import.meta.url), file, String(earwig), "second"], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  await new Promise<void>((resolve, reject) => {
    second.once("message", () => resolve());
    second.once("error", reject);
    second.once("exit", () => reject(new Error("the process that puts the settings back did not start")));
  });
  second.unref();
  return (original) => second.send({ original }, () => second.disconnect());
}

async function secondKeeper(): Promise<void> {
  let original: string | undefined;
  await new Promise<void>((resolve) => {
    process.once("message", (message) => {
      ({ original } = message as { original?: string });
      resolve();
    });
    process.once("disconnect", resolve);
    process.send?.("ready");
  });
  while (runs() && holds(file, earwig)) await pause();
  // Without its mark, somebody else has taken care of the settings.
  if (holds(file, earwig)) await releaseSurely(file, process.env, earwig, original);
}

try {
  if (role === "second") {
    await secondKeeper();
  } else {
    let stopped = false;
    const stop = () => {
      stopped = true;
      wake();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", ...(process.platform === "win32" ? (["SIGBREAK"] as const) : (["SIGQUIT"] as const))] as const) process.on(signal, stop);
    const tellSecond = process.platform === "win32" ? await startSecondKeeper() : undefined;
    if (!stopped && runs()) {
      const original = attach(file, process.env, earwig);
      tellSecond?.(original);
      if (welcome) process.stderr.write(welcome);
      while (!stopped && runs()) await pause();
      await releaseSurely(file, process.env, earwig, original);
    }
  }
} catch (error) {
  process.stderr.write(`earwig: ${(error as Error).message}\n`);
  process.exitCode = 1;
}
process.exit();
