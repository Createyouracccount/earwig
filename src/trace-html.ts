import { basename } from "node:path";
import { escapeHtml, page, tile } from "./html.js";
import { formatBytes } from "./report.js";
import { comparable, formatShare, outcome, sessionTitle, shortPath, type Trace, TRACE_LIMITS, traceNotes, traceTime, traceVerdict } from "./trace.js";

/** Cells in the picture of the file, at most. Those of a longer file have several lines each. */
const CELLS = 240;

function fileMap(trace: Trace): string {
  const state = new Uint8Array(trace.lines);
  for (const [from, to] of trace.given.ranges) state.fill(1, from, to + 1);
  for (const [from, to] of trace.tooShort) state.fill(2, from, to + 1);
  // Empty lines would look like gaps in what was given, so the picture leaves them out.
  const lines = [...state.keys()].filter((line) => state[line] !== 2);
  const cells = Math.min(CELLS, lines.length);
  let html = "";
  for (let cell = 0; cell < cells; cell++) {
    const inside = lines.slice(Math.floor((cell * lines.length) / cells), Math.floor(((cell + 1) * lines.length) / cells));
    const seen = inside.filter((line) => state[line] === 1).length;
    const [first = 0, last = first] = [inside[0], inside[inside.length - 1]];
    const which = first === last ? `line ${first + 1}` : `lines ${first + 1} to ${last + 1}`;
    // Any hit has to be visible, so the scale does not start at nothing.
    const strength = seen ? 0.4 + 0.6 * (seen / inside.length) : 0;
    html += `<i${seen ? ` class="on" style="opacity:${strength.toFixed(2)}"` : ""} data-tip="${escapeHtml(`${which}: ${seen ? (inside.length === 1 ? "given to a model" : `${seen} of ${inside.length} given to a model`) : "not found in what a model was given"}`)}"></i>`;
  }
  return `<div class="map">${html}</div><div class="ends"><span>line 1</span><span>line ${trace.lines}</span></div>`;
}

/** The page is one file and loads nothing from the network. */
export function renderTraceHtml(trace: Trace): string {
  const name = escapeHtml(basename(trace.file));
  const calls = trace.sessions.reduce((sum, session) => sum + session.calls.length, 0);
  const compared = !trace.notCompared;
  const map = compared
    ? `<section class="card">
<h2>Which parts a model was given</h2>
<p>The file from its first line to its last. A filled cell was found, in full or in part, in what went back to a model; a darker one has more such lines. Empty lines are left out. Point at a cell for its line numbers.</p>
${fileMap(trace)}
</section>
`
    : "";
  const sessions = trace.sessions
    .map((session) => {
      const rows = session.calls
        .map((call) => {
          const bar = compared ? `<td><div class="bar"><i style="width:${(call.share * 100).toFixed(1)}%;${call.share ? "" : "min-width:0"}"></i><span>${escapeHtml(formatShare(call.share))}</span></div></td>` : "";
          return `<tr><td class="n">${escapeHtml(traceTime(call.at))}</td><td>${escapeHtml(call.tool)}${call.senders || call.passedTo ? '<span class="tag blocked">look at this</span>' : ""}</td><td>${escapeHtml(call.about ?? "")}</td>${bar}<td>${escapeHtml(outcome(call, compared))}</td></tr>`;
        })
        .join("");
      return `<section class="card">
<h2>${escapeHtml(sessionTitle(session))}</h2>
<p>Session ${escapeHtml(session.id)}${compared ? ` · gave a model ${escapeHtml(formatShare(session.share))} of the file` : ""}</p>
<div class="wrap"><table>
<thead><tr><th class="n">When</th><th>Tool</th><th>What for</th>${compared ? '<th class="share">Share of the file</th>' : ""}<th>What came of it</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>
</section>
`;
    })
    .join("");
  return page(
    `earwig trace - ${name}`,
    `<h1>${name}</h1>
<p class="sub">${escapeHtml(shortPath(trace.file))} · ${escapeHtml(formatBytes(trace.size))} · last changed ${escapeHtml(traceTime(trace.modified))}</p>
<p class="verdict">${escapeHtml(traceVerdict(trace))}</p>
${traceNotes(trace)
  .map((note) => `<p class="note">${escapeHtml(note)}</p>\n`)
  .join("")}<div class="tiles">
${tile("Given to a model", compared ? formatShare(trace.given.share) : "not known")}
${tile("Lines given", compared ? `${trace.given.lines} of ${comparable(trace)}` : "not known")}
${tile("Sessions", String(trace.sessions.length))}
${tile("Tool calls", String(calls))}
</div>
${map}${sessions}<p class="foot">${escapeHtml(TRACE_LIMITS)} Commands are not repeated here, only what the agent said they were for, or the program they start with.</p>`,
  );
}
