import { goesByVariable, loadBundledOptOuts } from "./catalog.js";
import { isLoopbackHost } from "./host.js";
import type { HostSummary, ProcessSummary, RefusedSummary, SessionSummary } from "./summary.js";
import { CATEGORY_LABELS, type Category } from "./types.js";

/** SI units, such as `95.5 kB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export { CATEGORY_LABELS };

/** A connection with no recorded end has no byte count, so the sum is a lower bound, and unknown when there are no others. */
export function formatCounted(bytes: number, pending: number, conns: number): string {
  if (pending === 0) return formatBytes(bytes);
  return pending === conns && bytes === 0 ? "?" : `≥${formatBytes(bytes)}`;
}

export function unfinishedNote(summary: SessionSummary): string | undefined {
  if (summary.finished) return undefined;
  const { pending } = summary.totals;
  const open = pending > 0 ? ` ${pending} ${pending === 1 ? "connection has" : "connections have"} no byte count yet, shown as ? or ≥.` : "";
  return `This session has no end: it is still running, or it was cut short.${open}`;
}

export function leftRunningNote(summary: SessionSummary): string | undefined {
  const left = summary.leftRunning;
  if (!left) return undefined;
  return left === 1
    ? "1 process that the command started was still running at the end. Its later requests fail, unrecorded."
    : `${left} processes that the command started were still running at the end. Their later requests fail, unrecorded.`;
}

/** Older recordings do not say whether they looked; they are taken to have looked. */
export function lookedForDirect(summary: SessionSummary): boolean {
  return summary.directScan !== false && summary.directLooks?.done !== 0;
}

/** Why the list of connections around earwig is missing or may have gaps. */
export function directScanNote(summary: SessionSummary): string | undefined {
  if (summary.directScan === false) return "Connections around earwig were not looked for in this session (--no-direct-scan, --no-attribution with earwig attach, or a platform where that is not possible).";
  const looks = summary.directLooks;
  if (!looks || (looks.done > 0 && looks.failed === 0)) return undefined;
  if (looks.failed === 0) return "earwig did not get to look for connections around it before the end, so there may have been some.";
  if (looks.done === 0) return "earwig tried to look for connections around it and could not: the system tools it asks (ps, netstat, lsof) failed.";
  return `${looks.failed} of ${looks.done + looks.failed} looks for connections around earwig failed, so some may be missing here.`;
}

/** What the list of connections around earwig leaves out on purpose, for sessions that earwig did not start. */
export function earlierNote(summary: SessionSummary): string | undefined {
  const n = summary.directEarlier;
  if (!n) return undefined;
  return `Claude Code had made ${n === 1 ? "1 connection" : `${n} connections`} of its own by the time it started to go through earwig or just after, and ${n === 1 ? "it is" : "they are"} not listed. It makes one as it starts, before it reads its settings.`;
}

const reached = (summary: SessionSummary, category: Category) => summary.hosts.some((host) => host.category === category && host.established > 0);

/** Whether telemetry stayed off, as far as host names tell. */
export function optedOutNote(summary: SessionSummary): string | undefined {
  if (!summary.optedOut?.includes("telemetry")) return undefined;
  if (!reached(summary, "telemetry")) return "--optout telemetry was on. No host that is known for telemetry was reached through earwig.";
  const open = summary.command === "claude (attached)" ? ", and a session that was open already can send what it had collected before" : "";
  return `Telemetry hosts were contacted although --optout telemetry was on. Not every program goes by it${open}. \`earwig optouts\` lists each vendor's documented off switch.`;
}

/** Hosts that were let through although the user blocked, or opted out of, a category of traffic that is documented to go to them as well. */
export function sharedHostNotes(summary: SessionSummary): string[] {
  const { blockedCategories: blocked = [], optedOut = [] } = summary;
  return summary.hosts.flatMap((host) => {
    const shared = (host.alsoCarries ?? []).filter((category) => blocked.includes(category) || optedOut.includes(category));
    if (shared.length === 0 || host.blocked === host.conns) return [];
    const names = shared.map((category) => CATEGORY_LABELS[category].toLowerCase()).join(" and ");
    const covering = loadBundledOptOuts().filter((row) => row.covers?.[host.host]?.some((category) => shared.includes(category)));
    // With --optout, the switch of a program that goes by the variables is off already.
    const tools = new Set(covering.filter((row) => !optedOut.includes("telemetry") || !goesByVariable(row)).map((row) => row.tool));
    const onlyOptedOut = !shared.some((category) => blocked.includes(category));
    if (tools.size === 0 && (covering.length > 0 || onlyOptedOut)) return [];
    const way = tools.size > 0 ? `if it came from ${[...tools].join(" or ")}, its own switch can: \`earwig optouts\`` : "only a setting of the program that connects can, if it has one";
    return [`${host.host} was let through, and it is documented to carry ${names} as well. ${onlyOptedOut ? "--optout telemetry does not turn that off in every program" : "Blocking the category cannot separate the two"}; ${way}.`];
  });
}

interface Paint {
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
}

export function painter(color: boolean): Paint {
  const wrap = (code: number) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { bold: wrap(1), dim: wrap(2), red: wrap(31), yellow: wrap(33), cyan: wrap(36) };
}

function topProcs(host: HostSummary, limit = 2): string {
  const ranked = Object.entries(host.procs).sort((a, b) => b[1] - a[1]);
  const shown = ranked.slice(0, limit).map(([label]) => label);
  return ranked.length > limit ? `${shown.join(", ")} +${ranked.length - limit}` : shown.join(", ");
}

/** A host name is never cut shorter than this to make room for its tags. */
const MIN_HOST = 24;

/** Such as ` [blocked, new]`. */
function tagText(host: HostSummary): string {
  const tags: string[] = [];
  if (host.blocked === host.conns) tags.push("blocked");
  else if (host.blocked > 0) tags.push(`${host.blocked} blocked`);
  if (host.failed === host.conns) tags.push("unreachable");
  else if (host.failed > 0) tags.push(`${host.failed} failed`);
  if (host.unconfirmed > 0) tags.push(host.unconfirmed === host.conns ? "unconfirmed" : `${host.unconfirmed} unconfirmed`);
  if (host.plaintext === host.conns) tags.push("plaintext");
  else if (host.plaintext > 0) tags.push(`${host.plaintext} plaintext`);
  if (host.locked === false) tags.push("new");
  return tags.length ? ` [${tags.join(", ")}]` : "";
}

export function truncate(text: string, width: number): string {
  return text.length <= width ? text : text.slice(0, Math.max(0, width - 1)) + "…";
}

/** Such as `  └ curl ×50`, for several processes that share a label. */
function processName(proc: ProcessSummary): string {
  const indent = proc.depth > 0 ? "  ".repeat(proc.depth - 1) + "└ " : "";
  return indent + proc.label + (proc.instances > 1 ? ` ×${proc.instances}` : "");
}

function processRow(proc: ProcessSummary, nameWidth: number, talkedWidth: number, paint: Paint): string {
  const name = truncate(processName(proc), nameWidth).padEnd(nameWidth);
  // A parent that opened nothing itself is shown only to give its children a place in the tree.
  if (proc.conns === 0) return paint.dim(`  ${name}`).trimEnd();
  const hosts = truncate(proc.hosts.join(", "), talkedWidth);
  return `  ${name}  ${String(proc.conns).padStart(6)}  ${formatBytes(proc.up).padStart(11)}  ${paint.dim(hosts)}`;
}

export interface RenderOptions {
  color?: boolean;
  /** Terminal width. Infinity cuts nothing, for output that goes to a file or another program. */
  width?: number;
  /** One line on what the agent did meanwhile. */
  steps?: string;
}

function directLines(summary: SessionSummary, width: number, paint: Paint): string[] {
  if (summary.direct.length === 0) return [];
  const shown = summary.direct.slice(0, width === Infinity ? undefined : 12);
  const endpoint = (row: (typeof shown)[number]) => (row.remote.includes(":") ? `[${row.remote}]:${row.port}` : `${row.remote}:${row.port}`);
  const title = "WENT AROUND EARWIG";
  const addressWidth = Math.min(shown.reduce((max, row) => Math.max(max, endpoint(row).length), title.length), width === Infinity ? width : 48);
  const lines = ["", `  ${paint.yellow(title.padEnd(addressWidth))}  ${paint.dim("OPENED BY")}`];
  for (const row of shown) {
    const procs = Object.entries(row.procs)
      .sort((a, b) => b[1] - a[1])
      .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
      .join(", ");
    lines.push(`  ${truncate(endpoint(row), addressWidth).padEnd(addressWidth)}  ${paint.dim(truncate(procs, Math.max(12, width - addressWidth - 4)))}`);
  }
  if (summary.direct.length > shown.length) lines.push(paint.dim(`  … and ${summary.direct.length - shown.length} more`));
  const n = summary.direct.length;
  lines.push("");
  lines.push(paint.yellow(`  ${n} ${n === 1 ? "address was" : "addresses were"} reached directly, not through earwig: no host name, no byte count, no blocking.`));
  lines.push(paint.dim("  Found by looking at the open connections again and again, so one that was over quickly can be missing."));
  return lines;
}

export const refusedTarget = (row: Pick<RefusedSummary, "kind" | "port" | "host">) =>
  row.kind === "lookup" ? (row.host ? `name lookup: ${row.host}` : "name lookup") : row.port ? `port ${row.port}` : "another machine";

/** What is not known about refused attempts, which depends on the system. */
export function refusedGaps(rows: readonly RefusedSummary[]): string {
  if (rows.some((row) => row.port)) return " The system names the program and the port, not the address.";
  if (rows.some((row) => row.kind === "connection")) return " Of an attempt to reach an address, the system only says that there was one.";
  return "";
}

export function enforcedNote(summary: SessionSummary): string | undefined {
  if (!summary.enforced) return undefined;
  const n = (summary.refused ?? []).reduce((total, row) => total + row.count, 0);
  const gap = summary.refusalsIncomplete ? " What the system said about this is incomplete, so some may be missing here; they were refused all the same." : "";
  if (n === 0) return `--enforce was on: other machines could be reached through earwig only. No attempt to go around it was reported.${gap}`;
  return `--enforce was on: at least ${n} ${n === 1 ? "attempt" : "attempts"} to go around earwig ${n === 1 ? "was" : "were"} refused.${refusedGaps(summary.refused ?? [])}${gap}`;
}

function refusedLines(summary: SessionSummary, width: number, paint: Paint): string[] {
  const rows = summary.refused ?? [];
  if (rows.length === 0) return [];
  const title = "REFUSED (NOT THROUGH EARWIG)";
  const lines = ["", `  ${paint.red(title)}  ${paint.dim("TRIED BY")}`];
  for (const row of rows.slice(0, width === Infinity ? undefined : 12)) {
    const procs = Object.entries(row.procs)
      .sort((a, b) => b[1] - a[1])
      .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
      .join(", ");
    lines.push(`  ${refusedTarget(row).padEnd(title.length)}  ${paint.dim(truncate(procs, Math.max(12, width - title.length - 4)))}`);
  }
  if (width !== Infinity && rows.length > 12) lines.push(paint.dim(`  … and ${rows.length - 12} more`));
  return lines;
}

export function renderReport(summary: SessionSummary, options: RenderOptions = {}): string {
  const paint = painter(options.color ?? false);
  const width = Math.max(72, options.width ?? 100);
  const { totals } = summary;
  const lines: string[] = [];

  const headline = [
    `${totals.hosts} ${totals.hosts === 1 ? "host" : "hosts"}`,
    `${formatCounted(totals.up, totals.pending, totals.conns)} sent`,
    `${formatCounted(totals.down, totals.pending, totals.conns)} received`,
    `${totals.conns} ${totals.conns === 1 ? "connection" : "connections"}`,
  ];
  if (summary.durationMs !== undefined) headline.push(formatDuration(summary.durationMs));
  lines.push("");
  lines.push(`${paint.bold("earwig")} ${paint.dim("·")} ${summary.command} ${paint.dim("·")} ${headline.join(paint.dim(" · "))}`);

  const unfinished = unfinishedNote(summary);
  if (unfinished) lines.push(paint.yellow(`  ${unfinished}`));
  const scan = directScanNote(summary);
  // A command that was over in an instant is no reason for alarm; a look that failed is.
  const scanPaint = summary.directLooks?.failed ? paint.yellow : paint.dim;
  const earlier = earlierNote(summary);
  const left = leftRunningNote(summary);
  const enforced = enforcedNote(summary);

  if (summary.hosts.length === 0) {
    lines.push("");
    lines.push(paint.dim("  No proxied connections were seen. The program may ignore proxy environment variables."));
    lines.push(...directLines(summary, width, paint), ...refusedLines(summary, width, paint));
    if (enforced) lines.push("", paint.yellow(`  ${enforced}`));
    if (options.steps) lines.push("", `  ${options.steps}`);
    if (scan) lines.push(scanPaint(`  ${scan}`));
    if (earlier) lines.push(paint.dim(`  ${earlier}`));
    if (left) lines.push(paint.yellow(`  ${left}`));
    lines.push("");
    return lines.join("\n");
  }

  // Fixed numeric columns; the host and process columns share what is left.
  const fixed = 2 + 6 + 11 + 11 + 3 * 2;
  const flexible = width - fixed;
  const tagTexts = new Map(summary.hosts.map((h) => [h.host, tagText(h)]));
  const widest = summary.hosts.reduce((max, h) => Math.max(max, h.host.length + (tagTexts.get(h.host) ?? "").length), 20);
  const hostWidth = Math.min(widest, Math.floor(flexible * 0.6));
  const procWidth = Math.max(12, flexible - hostWidth);

  lines.push("");
  lines.push(paint.dim(`  ${"HOST".padEnd(hostWidth)}  ${"CONNS".padStart(6)}  ${"SENT".padStart(11)}  ${"RECEIVED".padStart(11)}  OPENED BY`));

  let currentCategory: Category | undefined;
  for (const host of summary.hosts) {
    if (host.category !== currentCategory) {
      currentCategory = host.category;
      const label = CATEGORY_LABELS[host.category];
      lines.push(host.category === "unknown" ? paint.yellow(`  ${label}`) : paint.cyan(`  ${label}`));
    }
    const tag = tagTexts.get(host.host) ?? "";
    // A long run of tags pushes the numbers of this row to the right instead of erasing the host.
    const name = truncate(host.host, Math.max(hostWidth - tag.length, Math.min(host.host.length, MIN_HOST)));
    const cell = (name + tag).padEnd(hostWidth);
    const painted = host.blocked === host.conns ? paint.red(cell) : host.locked === false || host.plaintext > 0 || host.established === 0 ? paint.yellow(cell) : cell;
    lines.push(
      `  ${painted}  ${String(host.conns).padStart(6)}  ${formatCounted(host.up, host.pending, host.conns).padStart(11)}  ${formatCounted(host.down, host.pending, host.conns).padStart(11)}  ${paint.dim(truncate(topProcs(host, width === Infinity ? Infinity : 2), procWidth))}`,
    );
  }

  // Only when something other than the wrapped command itself was talking.
  if (summary.processes.length > 1) {
    lines.push("");
    const longest = summary.processes.reduce((max, p) => Math.max(max, processName(p).length), 7);
    const nameWidth = Math.min(longest, Math.floor(width * 0.45));
    lines.push(paint.dim(`  ${"PROCESS".padEnd(nameWidth)}  ${"CONNS".padStart(6)}  ${"SENT".padStart(11)}  HOSTS TRIED`));
    const talkedWidth = Math.max(12, width - 2 - nameWidth - 2 - 6 - 2 - 11 - 2);
    for (const proc of summary.processes) lines.push(processRow(proc, nameWidth, talkedWidth, paint));
  }

  lines.push(...directLines(summary, width, paint), ...refusedLines(summary, width, paint));

  const notes: string[] = [];
  if (totals.blocked > 0) notes.push(paint.red(`${totals.blocked} ${totals.blocked === 1 ? "connection" : "connections"} blocked by policy.`));
  if (options.steps) notes.push(options.steps);
  if (enforced) notes.push(summary.refused?.length ? paint.yellow(enforced) : enforced);
  if (totals.newHosts > 0) {
    // `earwig lock` leaves out the blocked and the unreachable.
    const accepts = summary.hosts.some((h) => h.locked === false && h.established > 0);
    const advice = accepts ? "`earwig lock` accepts those reached; `--frozen` refuses." : "None was reached, so `earwig lock` has nothing to add.";
    notes.push(paint.yellow(`${totals.newHosts} ${totals.newHosts === 1 ? "host is" : "hosts are"} not in earwig.lock. ${advice}`));
  }
  if (totals.unknownHosts > 0) notes.push(`${totals.unknownHosts} ${totals.unknownHosts === 1 ? "host is" : "hosts are"} not in the catalog: purpose unknown. OPENED BY names the program that connected.`);
  if (totals.failed > 0) notes.push(`${totals.failed} ${totals.failed === 1 ? "connection" : "connections"} never reached the host (DNS failure, refusal or timeout).`);
  if (totals.unconfirmed > 0) notes.push(`${totals.unconfirmed} plaintext ${totals.unconfirmed === 1 ? "request" : "requests"} got an error or no answer through your proxy; earwig cannot tell whether the host was reached.`);
  // Named exactly: with `--block telemetry`, an error-reporting host that got through must not be called telemetry.
  const optedOut = optedOutNote(summary);
  if (optedOut) notes.push(reached(summary, "telemetry") ? paint.yellow(optedOut) : optedOut);
  const reporting = (["telemetry", "error-reporting"] as const).filter((category) => reached(summary, category) && !(optedOut && category === "telemetry"));
  if (reporting.length > 0) {
    const names = reporting.map((category) => CATEGORY_LABELS[category]).join(" and ").replace(" and E", " and e");
    notes.push(`${names} hosts were contacted. \`earwig optouts\` lists each vendor's documented off switch.`);
  }
  for (const note of sharedHostNotes(summary)) notes.push(paint.yellow(note));
  if (scan) notes.push(scanPaint(scan));
  if (earlier) notes.push(paint.dim(earlier));
  if (left) notes.push(paint.yellow(left));
  // A blocked request never reached the network, and loopback traffic stays on this machine.
  if (summary.hosts.some((h) => h.plaintextSent > 0 && !isLoopbackHost(h.host))) notes.push(paint.yellow("Plaintext HTTP was used: anyone on the network path can read that traffic."));
  lines.push("");
  for (const note of notes) lines.push(`  ${note}`);
  lines.push(paint.dim("  earwig sees host names and byte counts only. It cannot read encrypted traffic."));
  lines.push("");
  return lines.join("\n");
}
