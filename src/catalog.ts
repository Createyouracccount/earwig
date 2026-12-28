import { readFileSync } from "node:fs";
import { domainToUnicode, fileURLToPath } from "node:url";
import { canonicalHost, canonicalPattern } from "./host.js";
import type { CatalogEntry, Category, Classification } from "./types.js";

// A `*` stays inside one label, and never stands for part of an IPv6 address.
const WILD = "[^.:]*";

function unicodeLabel(label: string): string {
  return label.startsWith("xn--") && !label.includes("*") ? domainToUnicode(label) || label : label;
}

interface LabelMatcher {
  regex: RegExp;
  /** True for a label such as `xn--*`, which is compared with the label as sent. */
  wire: boolean;
}

interface Matcher {
  /** A leading `*.`: one or more whole labels in front. */
  deep: boolean;
  labels: LabelMatcher[];
}

function compile(canonical: string): Matcher {
  let labels = canonical.split(".");
  const deep = labels.length > 1 && labels[0] === "*";
  if (deep) labels = labels.slice(1);
  return {
    deep,
    labels: labels.map((label) => {
      const wire = label.includes("*") && label.startsWith("xn--");
      const body = (wire ? label : unicodeLabel(label))
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(WILD);
      return { wire, regex: new RegExp(`^${body}$`) };
    }),
  };
}

const compiled = new Map<string, Matcher>();
const canonicalPatterns = new Map<string, string>();

function canonicalOf(pattern: string): string {
  let canonical = canonicalPatterns.get(pattern);
  if (canonical === undefined) {
    canonical = canonicalPattern(pattern);
    canonicalPatterns.set(pattern, canonical);
  }
  return canonical;
}

/**
 * True when `host` matches `pattern`, which is an exact host name or contains `*`:
 *   - a leading `*.example.com` matches subdomains at any depth, but not example.com itself;
 *   - a `*` anywhere else matches within one label;
 *   - a lone `*` matches every host.
 *
 * Both sides are compared label by label in canonical spelling (see host.ts). A `*` is matched
 * against the Unicode form of a label: `*shop.de` matches `büchershop.de`, which clients send as
 * `xn--bchershop-q9a.de`, but not a name whose punycode happens to end in `shop`. Only a label
 * that begins with `xn--` and has a `*` is compared as sent.
 */
export function matchHost(pattern: string, host: string): boolean {
  if (pattern === "*") return true;
  const h = canonicalHost(host) ?? host.toLowerCase();
  const canonical = canonicalOf(pattern);
  if (!pattern.includes("*")) return canonical === h;
  // An IPv6 address is matched whole or not at all.
  if (h.includes(":")) return false;
  let matcher = compiled.get(pattern);
  if (!matcher) {
    matcher = compile(canonical);
    compiled.set(pattern, matcher);
  }
  const labels = h.split(".");
  const extra = labels.length - matcher.labels.length;
  if (matcher.deep ? extra < 1 : extra !== 0) return false;
  for (let i = 0; i < extra; i++) {
    const label = labels[i] as string;
    if (label === "" || label.includes(":")) return false;
  }
  return matcher.labels.every(({ regex, wire }, i) => {
    const label = labels[extra + i] as string;
    return regex.test(wire ? label : unicodeLabel(label));
  });
}

/** Looks hosts up in a list of catalog entries. The most specific pattern wins. */
export class Catalog {
  private readonly exact = new Map<string, CatalogEntry>();
  private readonly wildcards: CatalogEntry[] = [];

  constructor(entries: readonly CatalogEntry[]) {
    for (const entry of entries) {
      if (entry.pattern.includes("*")) this.wildcards.push(entry);
      else this.exact.set(canonicalPattern(entry.pattern), entry);
    }
    // More literal characters first, so `*.logs.example.com` beats `*.example.com`.
    const literal = (e: CatalogEntry) => e.pattern.replace(/\*/g, "").length;
    this.wildcards.sort((a, b) => literal(b) - literal(a));
  }

  get size(): number {
    return this.exact.size + this.wildcards.length;
  }

  entries(): CatalogEntry[] {
    return [...this.exact.values(), ...this.wildcards];
  }

  find(host: string): CatalogEntry | undefined {
    return this.exact.get(canonicalHost(host) ?? host.toLowerCase()) ?? this.wildcards.find((e) => matchHost(e.pattern, host));
  }

  classify(host: string): Classification {
    const entry = this.find(host);
    if (!entry) return { category: "unknown" };
    return { category: entry.category, ...(entry.alsoCarries ? { alsoCarries: entry.alsoCarries } : {}), owner: entry.owner, note: entry.note, source: entry.source };
  }
}

/** A vendor-documented switch that turns some of a tool's traffic off. */
interface OptOut {
  tool: string;
  what: string;
  how: string;
  source: string;
  /** Further pages that name a part of `how` the first one does not. */
  moreSources?: string[];
  /** Hosts where this traffic is mixed with other traffic, so that no block rule can stop it alone, and what the switch stops there. */
  covers?: Record<string, Category[]>;
}

/** What `--optout telemetry` sets: the switch of Claude Code, and the one that several programs share (https://donottrack.sh). */
export const TELEMETRY_OFF: Readonly<Record<string, string>> = { DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };

/** Whether the vendor says that one of these variables works this switch. */
export const goesByVariable = (row: OptOut): boolean => new RegExp(`\\b(${Object.keys(TELEMETRY_OFF).join("|")})\\b`).test(row.how);

export function loadBundledOptOuts(): OptOut[] {
  const file = fileURLToPath(new URL("../../catalog/opt-outs.json", import.meta.url));
  return (JSON.parse(readFileSync(file, "utf8")) as { optOuts: OptOut[] }).optOuts;
}

export function loadBundledCatalog(): Catalog {
  // dist/src/catalog.js -> ../../catalog/hosts.json
  const file = fileURLToPath(new URL("../../catalog/hosts.json", import.meta.url));
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { hosts: CatalogEntry[] };
  return new Catalog(parsed.hosts);
}
