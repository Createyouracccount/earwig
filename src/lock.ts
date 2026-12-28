import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { matchHost } from "./catalog.js";
import type { HostSummary } from "./summary.js";

export const LOCKFILE_NAME = "earwig.lock";

/**
 * The hosts this project's agent is expected to talk to. Keys are host patterns. Values are the
 * category seen when the host was locked, kept only so that diffs read well in review.
 */
export interface LockFile {
  version: 1;
  hosts: Record<string, string>;
}

/** The lockfile is there but cannot be used. */
export class LockError extends Error {}

export function readLock(file: string): LockFile | undefined {
  if (!existsSync(file)) return undefined;
  let parsed: Partial<LockFile> | null;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<LockFile> | null;
  } catch (error) {
    const why = error instanceof SyntaxError ? "it is not valid JSON (an unresolved merge conflict?)" : (error as Error).message;
    throw new LockError(`cannot read the lockfile ${file}: ${why}. Repair it, or delete it and run \`earwig lock\` again.`);
  }
  if (parsed?.version !== 1 || typeof parsed.hosts !== "object" || parsed.hosts === null) {
    throw new LockError(`${file} is not a version 1 earwig lockfile. Repair it, or delete it and run \`earwig lock\` again.`);
  }
  return { version: 1, hosts: copyHosts(parsed.hosts) };
}

/** Copies into an object with no prototype. Host names come from the network, and `__proto__` would vanish from an ordinary object. */
function copyHosts(hosts: Record<string, string>, keys: string[] = Object.keys(hosts)): Record<string, string> {
  const copy = Object.create(null) as Record<string, string>;
  for (const key of keys) {
    const value = Object.getOwnPropertyDescriptor(hosts, key)?.value as unknown;
    copy[key] = typeof value === "string" ? value : "unknown";
  }
  return copy;
}

/** Sorted keys keep the file stable under version control. */
export function serializeLock(lock: LockFile): string {
  return JSON.stringify({ version: 1, hosts: copyHosts(lock.hosts, Object.keys(lock.hosts).sort()) }, null, 2) + "\n";
}

export function writeLock(file: string, lock: LockFile): void {
  writeFileSync(file, serializeLock(lock));
}

interface LockUpdate {
  lock: LockFile;
  added: string[];
}

/**
 * Adds every host that a session actually reached. Existing entries, including hand-written
 * wildcards, are kept, and a host that one of them covers is not added again.
 */
export function mergeIntoLock(existing: LockFile | undefined, hosts: readonly HostSummary[]): LockUpdate {
  const lock: LockFile = { version: 1, hosts: copyHosts(existing?.hosts ?? {}) };
  const added: string[] = [];
  for (const host of hosts) {
    if (host.established === 0) continue; // Never lock in a host that was only refused or never reached.
    const covered = Object.keys(lock.hosts).some((pattern) => matchHost(pattern, host.host));
    if (covered) continue;
    lock.hosts[host.host] = host.category;
    added.push(host.host);
  }
  return { lock, added: added.sort() };
}
