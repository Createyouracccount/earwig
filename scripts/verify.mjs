// The one command that says whether this repository still keeps its promises:
// `npm run verify`. CI runs exactly this. No dependencies, no network.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(root, file), "utf8");
const failures = [];
const check = (name, problem) => {
  console.log(`${problem ? "FAIL" : "ok  "}  ${name}${problem ? `\n      ${problem}` : ""}`);
  if (problem) failures.push(name);
};
/** Runs a command and returns its output, or undefined after printing why it failed. */
function run(command, args, options = {}) {
  // On Windows, npm and the programs it installs are batch files, which only a shell starts, and a shell acts on spaces and signs.
  const shell = process.platform === "win32";
  const plain = (text) => (shell && /[^\w.:\\/@=+-]/.test(text) ? `"${text}"` : text);
  const result = spawnSync(plain(command), args.map(plain), { cwd: root, encoding: "utf8", shell, ...options });
  if (result.status === 0) return result.stdout;
  console.log(`${result.stdout ?? ""}${result.stderr ?? ""}${result.error ?? ""}`.trimEnd());
  return undefined;
}

// Ground rules from CONTRIBUTING.md that no test can see.
const pkg = JSON.parse(read("package.json"));
const runtime = ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((kind) => Object.keys(pkg[kind] ?? {}));
check("no runtime dependencies", runtime.length && `package.json lists ${runtime.join(", ")}`);

// Only the proxy opens connections, and only for the wrapped command. fence.ts
// starts a helper whose attempts the system refuses: they show that the log of
// refusals is being read. Its address belongs to nobody, and has to stay so.
// fence-inside.ts only opens sockets for earwig to listen on, behind the fence.
const MAY_CONNECT = ["proxy.ts", "dial.ts", "fence.ts", "fence-inside.ts"];
check("the helper behind the fence connects to nothing", /\bconnect\(|\bnames\.send\(|\bnew (?:net\.)?Socket\(/.test(read("src/fence-inside.ts")) && "src/fence-inside.ts opens a connection or sends a datagram");
const dialled = [...read("src/fence.ts").matchAll(/\bconnect\(([^)]*\)?[^)]*)\)/g)].map((match) => match[1]);
check("the helper of --enforce dials 192.0.2.1 only", (dialled.length !== 1 || !dialled[0].endsWith('"192.0.2.1"')) && `src/fence.ts has connect(${dialled.join("), connect(")})`);
// Judged by what a file imports: a call can be written in many ways (`get(…)`, `new net.Socket().connect(…)`).
const NETWORK = /^(?:node:)?(?:net|tls|https?|http2|dgram|dns|inspector)(?:\/|$)/;
const HARMLESS = /^\{\s*(?:(?:isIP|isIPv4|isIPv6|BlockList)\s*,?\s*)+\}$/; // Parts of node:net that only compare addresses.
const connects = readdirSync(join(root, "src")).filter((file) => {
  if (MAY_CONNECT.includes(file)) return false;
  const text = read(`src/${file}`);
  const imports = [...text.matchAll(/^import\s+(?!type\b)(?:([^"']*?)\s+from\s+)?["']([^"']+)["']/gm)].some(([, names = "", from]) => NETWORK.test(from) && !HARMLESS.test(names.trim()));
  return imports || /\bimport\(|\brequire\(|\bgetBuiltinModule\(|(?<![.\w])fetch\(|\bnew (?:WebSocket|EventSource)\(/.test(text);
});
check("earwig makes no requests of its own", connects.length && `src/${connects.join(", src/")} can open a connection; if that is right, add it to MAY_CONNECT in scripts/verify.mjs and say why`);

const patterns = JSON.parse(read("catalog/hosts.json")).hosts.length;
check("README states the catalog's size", !read("README.md").includes(`catalog of ${patterns} patterns`) && `catalog/hosts.json has ${patterns} patterns; update the README`);

// Every link from one document of the repository to another leads somewhere.
const documents = ["README.md", "CONTRIBUTING.md", "SECURITY.md", "AGENTS.md", ...readdirSync(join(root, "docs")).filter((file) => file.endsWith(".md")).map((file) => `docs/${file}`)];
const prose = (file) => read(file).replace(/^ *```[\s\S]*?^ *```/gm, "");
const anchors = (file) => [...prose(file).matchAll(/^#+ (.*)$/gm)].map(([, title]) => title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/ /g, "-"));
const broken = documents.flatMap((file) => [...prose(file).matchAll(/\]\((?!https?:)([^)\s]+)\)/g)].map((match) => match[1]).filter((link) => {
  const [path, anchor] = link.split("#");
  const target = path ? join(dirname(file), path) : file;
  return !existsSync(join(root, target)) || (anchor && !anchors(target).includes(anchor));
}).map((link) => `${file}: ${link}`));
check("every link in the documents leads somewhere", broken.length && broken.join(", "));

// `npm test` compiles from scratch, so a deleted test cannot keep running from dist/.
// Each test has a minute; the limit here is for a test runner that itself hangs.
const tests = run("npm", ["test"], { timeout: 240_000 });
if (tests !== undefined) {
  const skipped = Number(/skipped (\d+)/.exec(tests)?.[1] ?? NaN);
  check("tests pass", undefined);
  check("no test was skipped", skipped !== 0 && `${skipped} skipped: ${[...tests.matchAll(/^﹣ (.+?) \(/gm)].map((m) => m[1]).join("; ")}. They need curl, and lsof on macOS.`);
  const todo = Number(/todo (\d+)/.exec(tests)?.[1] ?? NaN);
  check("no test is marked todo", todo !== 0 && `${todo} marked todo: such a test may fail without anyone noticing`);
} else check("tests pass", "see the output above");

// The packed tarball must run on its own: this catches a file missing from "files".
const temp = mkdtempSync(join(tmpdir(), "earwig-verify-"));
try {
  const packed = run("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", temp]);
  const installed = packed && run("npm", ["install", "--silent", "--offline", "--no-audit", "--no-fund", "--prefix", temp, join(temp, packed.trim())]) !== undefined;
  const bin = join(temp, "node_modules", ".bin", "earwig"); // The link npm makes, so "bin" and the first line of the file count too.
  const env = { ...process.env, EARWIG_HOME: join(temp, "home") };
  const works = installed && [["--version"], ["explain", "registry.npmjs.org"], ["--", "node", "--version"]].every((args) => run(bin, args, { cwd: temp, env }) !== undefined);
  check("the packed tarball runs", !works && "see the output above");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

if (failures.length) console.log(`\nverify failed: ${failures.join(", ")}`);
process.exitCode = failures.length ? 1 : 0;
