import type { AgentStep, StepKind } from "./steps.js";
import { CATEGORY_LABELS, directScanNote, earlierNote, enforcedNote, formatBytes, formatCounted, formatDuration, leftRunningNote, lookedForDirect, optedOutNote, refusedGaps, refusedTarget, sharedHostNotes, unfinishedNote } from "./report.js";
import type { Session } from "./store.js";
import type { HostSummary, SessionSummary } from "./summary.js";
import type { CloseEvent, OpenEvent } from "./types.js";

/** Host names and process labels come from outside, so everything goes through here. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

const STYLE = `
:root{color-scheme:light;--plane:#f9f9f9;--surface:#fff;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,.1);--series:#257de0;--crit:#dc3c3d;--track:#f3f3f3}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--plane:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.1);--series:#338ced;--crit:#eb6263;--track:#232323}}
*{box-sizing:border-box}
body{margin:0;background:var(--plane);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1080px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:20px;margin:0}
h2{font-size:15px;margin:0 0 4px}
.sub{color:var(--ink2);margin:2px 0 24px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:18px 20px;margin-bottom:18px}
.card>p{color:var(--ink2);margin:0 0 14px;font-size:13px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px}
.tile{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px 16px}
.tile .label{color:var(--ink2);font-size:12px}
.tile .value{font-size:24px;font-weight:600;line-height:1.25}
.rows{display:grid;gap:6px}
.row{display:grid;grid-template-columns:minmax(140px,280px) 1fr;gap:12px;align-items:center}
.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.group{color:var(--ink2);font-size:12px;font-weight:600;margin-top:8px}
.track{position:relative;height:16px;background:var(--track);border-radius:3px}
.seg{position:absolute;top:2px;height:12px;min-width:3px;background:var(--series);border-radius:2px;box-shadow:0 0 0 1px var(--surface)}
.seg.blocked{background:var(--crit)}
.seg.step{background:var(--ink2)}
.key{display:flex;gap:16px;color:var(--ink2);font-size:12px;margin-bottom:8px}
.key i{display:inline-block;width:12px;height:12px;border-radius:2px;background:var(--series);margin-right:6px;vertical-align:-1px}
.key i.step{background:var(--ink2)}
.key i.blocked{background:var(--crit)}
.bar{display:flex;align-items:center;gap:8px;border-left:1px solid var(--axis);height:18px}
.bar i{display:block;height:16px;min-width:2px;background:var(--series);border-radius:0 4px 4px 0}
.bar span{font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.axis{display:grid;grid-template-columns:minmax(140px,280px) 1fr;gap:12px;color:var(--ink2);font-size:11px;margin-top:6px}
.axis div:last-child{display:flex;justify-content:space-between;font-variant-numeric:tabular-nums}
.wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--grid);vertical-align:top}
th{color:var(--ink2);font-size:12px;font-weight:600;white-space:nowrap}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
tr:last-child td{border-bottom:0}
.tag{display:inline-block;border:1px solid var(--border);border-radius:999px;padding:0 7px;font-size:11px;line-height:17px;margin-left:6px;white-space:nowrap}
.tag.blocked{border-color:var(--crit)}
.note{border-left:3px solid var(--crit);padding:2px 0 2px 12px;margin:0 0 18px;font-size:13px}
summary{cursor:pointer;font-size:15px;font-weight:600}
details[open] summary{margin-bottom:12px}
.verdict{font-size:17px;font-weight:600;margin:0 0 18px}
.map{display:flex;height:44px;background:var(--track);border-radius:4px;overflow:hidden}
.map i{flex:1 1 0;min-width:0}
.map i.on{background:var(--series);box-shadow:1px 0 0 var(--series)}
.ends{display:flex;justify-content:space-between;color:var(--ink2);font-size:11px;margin-top:6px}
th.share{min-width:170px}
.foot{color:var(--ink2);font-size:12px;margin-top:22px}
#tip{position:fixed;pointer-events:none;background:var(--ink);color:var(--surface);padding:5px 9px;border-radius:6px;font-size:12px;opacity:0;max-width:340px;z-index:5}
@media (max-width:640px){.row,.axis{grid-template-columns:1fr}}
`;

const SCRIPT = `
const tip=document.getElementById("tip");
document.addEventListener("mousemove",function(e){var t=e.target.closest("[data-tip]");if(!t){tip.style.opacity=0;return}tip.textContent=t.getAttribute("data-tip");tip.style.opacity=1;tip.style.left=Math.min(e.clientX+14,innerWidth-tip.offsetWidth-8)+"px";tip.style.top=(e.clientY+16)+"px"});
`;

function tags(host: HostSummary): string {
  const out: string[] = [];
  if (host.blocked === host.conns) out.push('<span class="tag blocked">✕ blocked</span>');
  else if (host.blocked > 0) out.push(`<span class="tag blocked">✕ ${host.blocked} blocked</span>`);
  if (host.failed === host.conns) out.push('<span class="tag">unreachable</span>');
  else if (host.failed > 0) out.push(`<span class="tag">${host.failed} failed</span>`);
  if (host.unconfirmed > 0) out.push(`<span class="tag">${host.unconfirmed === host.conns ? "unconfirmed" : `${host.unconfirmed} unconfirmed`}</span>`);
  if (host.plaintext === host.conns) out.push('<span class="tag">plaintext</span>');
  else if (host.plaintext > 0) out.push(`<span class="tag">${host.plaintext} plaintext</span>`);
  if (host.locked === false) out.push('<span class="tag">new</span>');
  return out.join("");
}

export function tile(label: string, value: string): string {
  return `<div class="tile"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div></div>`;
}

/** Runs `body` for each host, inserting a category heading whenever the category changes. */
function grouped(hosts: readonly HostSummary[], body: (host: HostSummary) => string): string {
  let current: string | undefined;
  let html = "";
  for (const host of hosts) {
    if (host.category !== current) {
      current = host.category;
      html += `<div class="group">${escapeHtml(CATEGORY_LABELS[host.category])}</div>`;
    }
    html += body(host);
  }
  return html;
}

function directSection(summary: SessionSummary): string {
  if (summary.direct.length === 0) return "";
  const rows = summary.direct
    .map((row) => {
      const procs = Object.entries(row.procs)
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
        .join(", ");
      const endpoint = row.remote.includes(":") ? `[${row.remote}]:${row.port}` : `${row.remote}:${row.port}`;
      return `<tr><td class="host">${escapeHtml(endpoint)}</td><td>${escapeHtml(procs)}</td><td class="n">${escapeHtml(formatDuration(row.firstT))}</td></tr>`;
    })
    .join("");
  return `<section class="card">
<h2>Went around earwig</h2>
<p>These addresses were reached without using the proxy, by the wrapped command, by a session that earwig was attached to, or by a process that one of them started. earwig found them by looking at the open connections again and again, so it knows the address and the process but not the host name or the byte count, it could not block them, and one that was over quickly can be missing.</p>
<div class="wrap"><table>
<thead><tr><th>Address</th><th>Opened by</th><th class="n">First seen at</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</section>
`;
}

function refusedSection(summary: SessionSummary): string {
  if (!summary.refused?.length) return "";
  const rows = summary.refused
    .map((row) => {
      const procs = Object.entries(row.procs)
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
        .join(", ");
      return `<tr><td>${escapeHtml(refusedTarget(row))}</td><td>${escapeHtml(procs)}</td><td class="n">${escapeHtml(String(row.count))}</td><td class="n">${escapeHtml(formatDuration(row.firstT))}</td></tr>`;
    })
    .join("");
  return `<section class="card">
<h2>Refused: tried to go around earwig</h2>
<p>With --enforce, the system refuses connections to other machines that do not go through earwig.${escapeHtml(refusedGaps(summary.refused))} A name lookup is a program asking where a host is.</p>
<div class="wrap"><table>
<thead><tr><th>Aimed at</th><th>Tried by</th><th class="n">Attempts, at least</th><th class="n">First at</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</section>
`;
}

/** In the time zone of this machine: `2026-12-25 14:03:05 +09:00`. */
function localTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const two = (n: number) => String(Math.trunc(n)).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())} ${offset < 0 ? "-" : "+"}${two(Math.abs(offset) / 60)}:${two(Math.abs(offset) % 60)}`;
}

function outcomeText(open: OpenEvent, close: CloseEvent | undefined): string {
  if (open.action === "block") return `blocked (${open.rule ?? "policy"})`;
  if (!close) return "no recorded end";
  if (close.failed) return `never connected (${close.error ?? "failed"})`;
  if (close.unconfirmed) return close.error ?? "not confirmed";
  return close.error ? `ended: ${close.error}` : "completed";
}

const whoText = (open: OpenEvent) => (open.proc ? open.proc.chain.join(" > ") || open.proc.label : "unattributed");

/** Every connection as a row, so that nothing on the page exists only under the mouse pointer. */
function connectionSection(session: Session): string {
  if (session.opens.length === 0) return "";
  const rows = session.opens
    .map((open) => {
      const close = session.closes.get(open.id);
      const bytes = (n: number | undefined) => (n === undefined ? "?" : formatBytes(n));
      const lasted = close ? formatDuration(Math.max(0, close.t - open.t)) : "?";
      return `<tr><td class="n">${escapeHtml((open.t / 1000).toFixed(1))}s</td><td class="n">${escapeHtml(lasted)}</td><td>${escapeHtml(`${open.host}:${open.port}`)}</td><td class="n">${escapeHtml(open.action === "block" ? "0 B" : bytes(close?.up))}</td><td class="n">${escapeHtml(open.action === "block" ? "0 B" : bytes(close?.down))}</td><td>${escapeHtml(whoText(open))}</td><td>${escapeHtml(outcomeText(open, close))}</td></tr>`;
    })
    .join("");
  return `<details class="card">
<summary>Every connection (${session.opens.length})</summary>
<div class="wrap"><table>
<thead><tr><th class="n">Opened at</th><th class="n">Lasted</th><th>Host</th><th class="n">Sent</th><th class="n">Received</th><th>Opened by</th><th>Outcome</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</details>
`;
}

const STEP_ROWS: Array<[StepKind, string]> = [
  ["read", "Read a file"],
  ["command", "Ran a command"],
  ["write", "Wrote a file"],
  ["other", "Used another tool"],
];

const returnedText = (step: AgentStep) =>
  step.returned === undefined ? "no answer on record" : `${step.returned > 0 || !step.media ? formatBytes(step.returned) : ""}${step.media ? `${step.returned ? " and " : ""}a picture or document` : ""}`;

/** One row of the timeline per kind of tool. */
function stepRows(steps: readonly AgentStep[], pct: (t: number) => string): string {
  if (steps.length === 0) return "";
  const rows = STEP_ROWS.map(([kind, label]) => {
    const marks = steps
      .filter((step) => step.kind === kind)
      .map((step) => {
        const what = `${step.tool}${step.target ? ` (${step.target})` : ""} at ${formatDuration(step.t)}${step.subagent ? ", by a subagent" : ""} - ${step.failed ? "failed, " : ""}back to the model: ${returnedText(step)}`;
        return `<div class="seg step" style="left:${pct(step.t)}%;width:${pct(Math.max((step.end ?? step.t) - step.t, 0))}%" data-tip="${escapeHtml(what)}"></div>`;
      })
      .join("");
    return marks ? `<div class="row"><div class="name">${label}</div><div class="track">${marks}</div></div>` : "";
  });
  return `<div class="group">What the agent did</div>${rows.join("")}`;
}

function refusedRow(session: Session, pct: (t: number) => string): string {
  if (session.refusals.length === 0) return "";
  const marks = session.refusals
    .map((event) => {
      const what = `${refusedTarget(event)} at ${formatDuration(event.t)}: refused, not through earwig${event.proc ? ` - ${event.proc.label}` : ""}`;
      return `<div class="seg blocked" style="left:${pct(event.t)}%;width:0" data-tip="${escapeHtml(what)}"></div>`;
    })
    .join("");
  return `<div class="group">Tried to go around earwig</div><div class="row"><div class="name">refused by the system</div><div class="track">${marks}</div></div>`;
}

function stepSection(steps: readonly AgentStep[]): string {
  if (steps.length === 0) return "";
  const rows = steps
    .map(
      (step) =>
        `<tr><td class="n">${escapeHtml((step.t / 1000).toFixed(1))}s</td><td>${escapeHtml(step.tool)}${step.subagent ? '<span class="tag">subagent</span>' : ""}${step.failed ? '<span class="tag blocked">failed</span>' : ""}</td><td>${escapeHtml(step.target ?? "")}</td><td class="n">${escapeHtml(returnedText(step))}</td></tr>`,
    )
    .join("");
  return `<details class="card"${steps.length <= 25 ? " open" : ""}>
<summary>Every step of the agent (${steps.length})</summary>
<p>From Claude Code's own record on this machine. What went back to the model is sent to the model's host with the next request, and again with later ones. \`earwig trace &lt;file&gt;\` shows how much of one file that was.</p>
<div class="wrap"><table>
<thead><tr><th class="n">At</th><th>Tool</th><th>Used on</th><th class="n">Back to the model</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</details>
`;
}

/** `title` and `body` are HTML, so what is in them has been escaped already. */
export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
<div id="tip" role="tooltip"></div>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/** The page is one file and loads nothing from the network: no fonts, scripts or images. */
export function renderHtml(session: Session, summary: SessionSummary, steps: readonly AgentStep[] = []): string {
  const { totals } = summary;
  // Not Math.max(...times): a long session has more events than a call can take arguments.
  const span = session.opens.reduce((max, o) => Math.max(max, session.closes.get(o.id)?.t ?? o.t), Math.max(summary.durationMs ?? 0, 1, ...steps.slice(-1).map((step) => step.t)));
  const pct = (t: number) => (Math.min(1, t / span) * 100).toFixed(3);

  const timeline = grouped(summary.hosts, (host) => {
    const segments = session.opens
      .filter((open) => open.host === host.host)
      .map((open) => {
        const close = session.closes.get(open.id);
        const end = close?.t ?? open.t;
        const moved = close && !close.failed && !close.unconfirmed ? `, sent ${formatBytes(close.up)}, received ${formatBytes(close.down)}` : "";
        const tipText = `${host.host} at ${formatDuration(open.t)}: ${outcomeText(open, close)}${moved} - ${whoText(open)}`;
        return `<div class="seg${open.action === "block" ? " blocked" : ""}" style="left:${pct(open.t)}%;width:${pct(Math.max(end - open.t, 0))}%" data-tip="${escapeHtml(tipText)}"></div>`;
      })
      .join("");
    return `<div class="row"><div class="name" title="${escapeHtml(host.host)}">${escapeHtml(host.host)}${tags(host)}</div><div class="track">${segments}</div></div>`;
  });

  const maxUp = summary.hosts.reduce((max, h) => Math.max(max, h.up), 1);
  const sent = grouped(summary.hosts, (host) => {
    const width = ((host.up / maxUp) * 100).toFixed(2);
    return `<div class="row" data-tip="${escapeHtml(`${host.host}: sent ${formatCounted(host.up, host.pending, host.conns)}, received ${formatCounted(host.down, host.pending, host.conns)}${host.unconfirmed > 0 ? " (for some requests, delivery to the host is unconfirmed)" : ""}`)}"><div class="name">${escapeHtml(host.host)}</div><div class="bar"><i style="width:${width}%"></i><span>${escapeHtml(formatCounted(host.up, host.pending, host.conns))}</span></div></div>`;
  });

  const rows = summary.hosts
    .map((host) => {
      const procs = Object.entries(host.procs)
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => `${escapeHtml(label)} ×${count}`)
        .join("<br>");
      return `<tr><td>${escapeHtml(host.host)}${tags(host)}</td><td>${escapeHtml(CATEGORY_LABELS[host.category])}</td><td>${escapeHtml(host.owner ?? "")}</td><td class="n">${host.conns}</td><td class="n">${escapeHtml(formatCounted(host.up, host.pending, host.conns))}</td><td class="n">${escapeHtml(formatCounted(host.down, host.pending, host.conns))}</td><td>${procs}</td></tr>`;
    })
    .join("");

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => `<span>${escapeHtml(formatDuration(span * f))}</span>`).join("");
  const notes = [unfinishedNote(summary), enforcedNote(summary), directScanNote(summary), earlierNote(summary), leftRunningNote(summary), optedOutNote(summary), ...sharedHostNotes(summary)].filter((note) => note !== undefined);
  const scanned = lookedForDirect(summary);

  return page(
    `earwig report - ${escapeHtml(summary.command)}`,
    `<h1>earwig report: ${escapeHtml(summary.command)}</h1>
<p class="sub">Session ${escapeHtml(summary.id)} · started ${escapeHtml(localTime(summary.startedAt))}${summary.durationMs !== undefined ? ` · ran ${escapeHtml(formatDuration(summary.durationMs))}` : ""}</p>
${notes.map((note) => `<p class="note">${escapeHtml(note)}</p>\n`).join("")}<div class="tiles">
${tile("Hosts reached", String(totals.reached))}
${tile("Hosts tried", String(totals.hosts))}
${tile("Sent", formatCounted(totals.up, totals.pending, totals.conns))}
${tile("Received", formatCounted(totals.down, totals.pending, totals.conns))}
${tile("Connections", String(totals.conns))}
${tile("Blocked connections", String(totals.blocked))}
${tile("Hosts not in catalog", String(totals.unknownHosts))}
</div>
<section class="card">
<h2>${steps.length ? "What the agent did, and what went over the network" : "When each connection was attempted"}</h2>
<p>One mark per connection (or per plaintext HTTP request), placed from when it opened to when it closed. Hover a mark for details, or open the list of every connection below.</p>
<div class="key">${steps.length ? '<span><i class="step"></i>step of the agent</span>' : ""}<span><i></i>connection</span><span><i class="blocked"></i>blocked or refused</span></div>
<div class="rows">${stepRows(steps, pct)}${timeline}${refusedRow(session, pct)}</div>
<div class="axis"><div></div><div>${ticks}</div></div>
</section>
${stepSection(steps)}<section class="card">
<h2>Bytes sent, by host</h2>
<p>Bytes the wrapped command and its child processes sent to each host. Everything not tagged plaintext travelled inside a tunnel that earwig cannot read.${totals.unconfirmed > 0 ? " For a request tagged unconfirmed, the bytes went to your proxy; whether the host received them is not known." : ""}</p>
<div class="rows">${sent}</div>
</section>
<section class="card">
<h2>All hosts</h2>
<div class="wrap"><table>
<thead><tr><th>Host</th><th>Category</th><th>Owner</th><th class="n">Connections</th><th class="n">Sent</th><th class="n">Received</th><th>Opened by</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</section>
${refusedSection(summary)}${directSection(summary)}${connectionSection(session)}<p class="foot">earwig records host names, byte counts and the opening process. It does not decrypt traffic, so it cannot say what the bytes contained. ${scanned ? "Programs that ignore proxy settings appear only if earwig found one of their connections in its regular looks at what is open." : "Programs that ignore proxy settings do not appear at all in this session."}</p>`,
  );
}
