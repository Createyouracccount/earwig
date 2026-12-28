import { matchHost } from "./catalog.js";
import { canonicalHost, canonicalPattern, hostWithin, isLoopbackHost, lowerAscii } from "./host.js";
import { CATEGORIES, CATEGORY_LABELS, type Category, type Verdict, isCategory } from "./types.js";

/** The rule that a block event names when the host is not in the lockfile. */
export const NOT_IN_LOCK = "not in earwig.lock";

export interface PolicyOptions {
  /** Categories or host patterns to refuse. */
  block?: string[];
  /** Categories or host patterns that are always let through. Wins over `block` and `frozen`. */
  allow?: string[];
  /** Refuse every host that is not in `lockedHosts`. */
  frozen?: boolean;
  /** Host patterns from the lockfile. Undefined means no lockfile; an empty list is a lockfile that lists nothing. */
  lockedHosts?: string[];
  /** Let this machine's own addresses through unless a rule names them. Some clients send loopback traffic to the proxy although told not to. */
  loopbackExempt?: boolean;
}

/** A rule keeps the kind it was written as: `docs` is a category, `docs.` is a host. */
type Rule = { category: Category } | { pattern: string };

const spelled = (text: string) => lowerAscii(text.trim()).replace(/[\s_]+/g, "-");
const CATEGORY_BY_LABEL = new Map(CATEGORIES.map((category) => [spelled(CATEGORY_LABELS[category]), category]));

/** The category a rule names, by its own name in any case or by the heading reports print for it. */
function categoryOf(rule: string): Category | undefined {
  const name = spelled(rule);
  return isCategory(name) ? name : CATEGORY_BY_LABEL.get(name);
}

function parseRule(text: string): Rule {
  // Decided before canonicalising, or `docs.` would lose its dot and become the category `docs`.
  const category = categoryOf(text);
  return category ? { category } : { pattern: canonicalPattern(text) };
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min((row[j] as number) + 1, (next[j - 1] as number) + 1, (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length] as number;
}

/** Why a rule could never match, or undefined for a usable one. Accepted quietly, such a rule would let out the traffic it was meant to stop. */
export function ruleProblem(text: string): string | undefined {
  if (categoryOf(text) || text === "*") return undefined;
  if (/\s/.test(text)) return "it contains a space; separate rules with commas";
  if (/^[0-9a-f.:[\]]+\/\d+$/i.test(text)) return "address ranges are not supported; name the hosts";
  const wild = text.includes("*");
  if (!wild && !canonicalHost(text)) {
    const inner = hostWithin(text);
    if (text.startsWith(".") && canonicalHost(text.slice(1))) return `to cover every subdomain write *${text}`;
    if (inner) return `a rule is a host name without scheme, port or path, and covers every port: write ${inner}`;
    return "it is not a host name";
  }
  if (wild && !/^[\p{L}\p{M}\p{N}._*-]+$/u.test(text)) return "it is not a host pattern; a pattern looks like *.example.com";
  // One word: most likely a category that was misspelled.
  if (!/[.:\u3002\uff0e\uff61]/.test(text) && lowerAscii(text) !== "localhost") {
    // One slip per four letters: with more, every short word resembles some category.
    const [nearest] = CATEGORIES.map((category) => ({ category, edits: distance(spelled(text), category) }))
      .filter(({ category, edits }) => edits <= Math.max(1, Math.floor(category.length / 4)))
      .sort((a, b) => a.edits - b.edits);
    const hint = nearest ? `did you mean ${nearest.category}?` : `categories are ${CATEGORIES.join(", ")}.`;
    return `there is no such category; ${hint} For a host with that one-word name write ${text}. with a dot at the end`;
  }
  return undefined;
}

function ruleMatches(rule: Rule, host: string, category: Category): boolean {
  return "category" in rule ? rule.category === category : matchHost(rule.pattern, host);
}

function ruleText(rule: Rule): string {
  return "category" in rule ? rule.category : rule.pattern;
}

/**
 * Decides whether a connection may leave. In this order:
 *   1. an `allow` rule lets the host through;
 *   2. a `block` rule refuses it;
 *   3. in frozen mode, a host that is not in the lockfile is refused;
 *   4. everything else is allowed.
 * With `loopbackExempt`, a category, `*` or frozen mode does not refuse this machine itself.
 */
export class Policy {
  private readonly block: Rule[];
  private readonly allow: Rule[];
  private readonly frozen: boolean;
  private readonly locked: string[] | undefined;
  private readonly loopbackExempt: boolean;

  constructor(options: PolicyOptions = {}) {
    // In canonical spelling, so that a rule matches however the client spells the host.
    this.block = (options.block ?? []).map(parseRule);
    this.allow = (options.allow ?? []).map(parseRule);
    this.frozen = options.frozen ?? false;
    this.locked = options.lockedHosts?.map(canonicalPattern);
    this.loopbackExempt = options.loopbackExempt ?? false;
  }

  get blockedCategories(): Category[] {
    return this.block.flatMap((rule) => ("category" in rule ? [rule.category] : []));
  }

  /** Block rules for one host name that have let its subdomains through: `example.com` does not cover `api.example.com`. */
  missedSubdomains(reached: readonly string[]): { rule: string; hosts: string[] }[] {
    return this.block.flatMap((rule) => {
      if ("category" in rule || rule.pattern.includes("*")) return [];
      // A host that --allow names went through on purpose.
      const hosts = reached.filter((host) => host.endsWith(`.${rule.pattern}`) && !this.allow.some((allowed) => "pattern" in allowed && matchHost(allowed.pattern, host)));
      return hosts.length ? [{ rule: rule.pattern, hosts }] : [];
    });
  }

  isLocked(host: string): boolean {
    return (this.locked ?? []).some((pattern) => matchHost(pattern, host));
  }

  /** True when a lockfile was loaded, even an empty one. */
  get hasLock(): boolean {
    return this.locked !== undefined;
  }

  decide(host: string, category: Category): Verdict {
    if (this.allow.some((rule) => ruleMatches(rule, host, category))) return { action: "allow" };
    const exempt = this.loopbackExempt && isLoopbackHost(host);
    const blocking = this.block.find((rule) => ruleMatches(rule, host, category) && !(exempt && ("category" in rule || rule.pattern === "*")));
    if (blocking) return { action: "block", rule: ruleText(blocking) };
    if (this.frozen && !this.isLocked(host) && !exempt) return { action: "block", rule: NOT_IN_LOCK };
    return { action: "allow" };
  }
}
