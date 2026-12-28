#!/usr/bin/env node
// Turns terminal output (with ANSI colours) into an SVG picture of a terminal.
// The README's demo image is produced with it from a real session, so the
// picture can be regenerated instead of being redrawn by hand:
//
//   FORCE_COLOR=1 COLUMNS=104 earwig report <session> | node scripts/render-demo.mjs '$ earwig claude -p "…"' > docs/demo.svg
//
// Usage: render-demo.mjs [prompt line ...] < ansi-text > picture.svg

import { readFileSync } from "node:fs";

const FONT_SIZE = 13;
const CHAR_WIDTH = FONT_SIZE * 0.602; // Advance of the common monospace fonts, close enough for a left-aligned listing.
const LINE_HEIGHT = 19;
const PAD_X = 18;
const TITLE_BAR = 34;
const PAD_BOTTOM = 14;

const COLORS = { fg: "#d6d9de", dim: "#8a919c", red: "#ff7b72", yellow: "#e3b341", cyan: "#56c7d6", bg: "#12151a", bar: "#1c2027", border: "#2c313a" };

const escapeXml = (text) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

/** Splits one line into runs of text that share a style. Only the codes earwig emits are understood. */
function parseLine(line) {
  const runs = [];
  let style = { bold: false, dim: false, color: undefined };
  let last = 0;
  const pattern = /\x1b\[(\d+)m/g;
  for (let match; (match = pattern.exec(line)); ) {
    if (match.index > last) runs.push({ text: line.slice(last, match.index), ...style });
    last = pattern.lastIndex;
    const code = Number(match[1]);
    if (code === 0) style = { bold: false, dim: false, color: undefined };
    else if (code === 1) style = { ...style, bold: true };
    else if (code === 2) style = { ...style, dim: true };
    else if (code === 31) style = { ...style, color: COLORS.red };
    else if (code === 33) style = { ...style, color: COLORS.yellow };
    else if (code === 36) style = { ...style, color: COLORS.cyan };
  }
  if (last < line.length) runs.push({ text: line.slice(last), ...style });
  return runs;
}

const prompts = process.argv.slice(2);
const body = readFileSync(0, "utf8").replace(/\r/g, "").replace(/\n+$/, "").split("\n");
const lines = [...prompts.map((text) => [{ text, bold: true, dim: false, color: undefined }]), ...body.map(parseLine)];
const columns = Math.max(...lines.map((runs) => runs.reduce((n, run) => n + [...run.text].length, 0)), 40);
const width = Math.ceil(PAD_X * 2 + columns * CHAR_WIDTH);
const height = TITLE_BAR + lines.length * LINE_HEIGHT + PAD_BOTTOM;

const text = lines
  .map((runs, row) => {
    const spans = runs
      .map((run) => {
        const fill = run.color ?? (run.dim ? COLORS.dim : COLORS.fg);
        return `<tspan fill="${fill}"${run.bold ? ' font-weight="700"' : ""}>${escapeXml(run.text)}</tspan>`;
      })
      .join("");
    return `<text x="${PAD_X}" y="${TITLE_BAR + (row + 1) * LINE_HEIGHT - 5}" xml:space="preserve">${spans}</text>`;
  })
  .join("\n");

process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Terminal output of earwig wrapped around a coding agent: the hosts it contacted, bytes sent and received, and the process that opened each connection">
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="9" fill="${COLORS.bg}" stroke="${COLORS.border}"/>
<path d="M1 ${TITLE_BAR - 6}V9.5a8.5 8.5 0 0 1 8.5-8.5H${width - 9.5}a8.5 8.5 0 0 1 8.5 8.5V${TITLE_BAR - 6}Z" fill="${COLORS.bar}"/>
<circle cx="20" cy="14" r="5.5" fill="#ff5f57"/><circle cx="38" cy="14" r="5.5" fill="#febc2e"/><circle cx="56" cy="14" r="5.5" fill="#28c840"/>
<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace" font-size="${FONT_SIZE}">
${text}
</g>
</svg>
`);
