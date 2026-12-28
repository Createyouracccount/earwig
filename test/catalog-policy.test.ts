import assert from "node:assert/strict";
import { test } from "node:test";
import { Catalog, goesByVariable, loadBundledCatalog, loadBundledOptOuts, matchHost } from "../src/catalog.js";
import { canonicalHost, canonicalPattern } from "../src/host.js";
import { Policy } from "../src/policy.js";
import { parseAuthority } from "../src/proxy.js";
import { CATEGORIES, isCategory } from "../src/types.js";

test("matchHost: exact names match only themselves", () => {
  assert.equal(matchHost("api.example.com", "api.example.com"), true);
  assert.equal(matchHost("api.example.com", "API.Example.com"), true);
  assert.equal(matchHost("api.example.com", "evil-api.example.com"), false);
  assert.equal(matchHost("example.com", "api.example.com"), false);
});

test("matchHost: a wildcard matches subdomains at any depth but not the apex or a lookalike", () => {
  assert.equal(matchHost("*.example.com", "a.example.com"), true);
  assert.equal(matchHost("*.example.com", "a.b.example.com"), true);
  assert.equal(matchHost("*.example.com", "example.com"), false);
  assert.equal(matchHost("*.example.com", "notexample.com"), false);
  assert.equal(matchHost("*.example.com", "example.com.evil.net"), false);
});

test("matchHost: a mid-pattern wildcard stays inside one label", () => {
  assert.equal(matchHost("bedrock-runtime.*.amazonaws.com", "bedrock-runtime.us-east-1.amazonaws.com"), true);
  assert.equal(matchHost("bedrock-runtime.*.amazonaws.com", "bedrock-runtime.a.b.amazonaws.com"), false);
  assert.equal(matchHost("otlp-gateway-*.grafana.net", "otlp-gateway-prod-eu-west-0.grafana.net"), true);
  assert.equal(matchHost("otlp-gateway-*.grafana.net", "otlp-gateway-x.evil.grafana.net"), false);
  assert.equal(matchHost("*-aiplatform.googleapis.com", "us-central1-aiplatform.googleapis.com"), true);
  assert.equal(matchHost("a.b", "axb"), false, "a dot in a pattern is a literal dot");
});

test("the bundled catalog classifies hosts seen in real sessions", () => {
  const catalog = loadBundledCatalog();
  assert.equal(catalog.classify("api.anthropic.com").category, "model-api");
  assert.equal(catalog.classify("http-intake.logs.us5.datadoghq.com").category, "telemetry");
  assert.equal(catalog.classify("registry.npmjs.org").category, "package-registry");
  assert.equal(catalog.classify("mcp-proxy.anthropic.com").category, "mcp");
  assert.equal(catalog.classify("definitely-not-listed.example").category, "unknown");
});

test("Catalog: the most specific pattern wins", () => {
  const catalog = new Catalog([
    { pattern: "*.example.com", owner: "Example", category: "other" },
    { pattern: "*.logs.example.com", owner: "Example", category: "telemetry" },
    { pattern: "api.example.com", owner: "Example", category: "model-api" },
  ]);
  assert.equal(catalog.classify("api.example.com").category, "model-api");
  assert.equal(catalog.classify("us5.logs.example.com").category, "telemetry");
  assert.equal(catalog.classify("www.example.com").category, "other");
  assert.deepEqual(catalog.classify("nothing.test"), { category: "unknown" });
});

test("the bundled catalog loads, uses known categories, and cites a source for every row", () => {
  const catalog = loadBundledCatalog();
  const all = catalog.entries();
  assert.ok(all.length > 100, "the catalog should not ship empty");
  for (const entry of all) {
    assert.ok(isCategory(entry.category), `${entry.pattern}: unknown category ${entry.category}`);
    assert.notEqual(entry.category, "unknown", `${entry.pattern}: "unknown" is reserved for hosts outside the catalog`);
    assert.ok(entry.owner, `${entry.pattern}: missing owner`);
    assert.match(entry.source ?? "", /^https:\/\//, `${entry.pattern}: every catalog row needs a source URL`);
    assert.match(entry.pattern, /^[a-z0-9.*-]+$/, `${entry.pattern}: malformed pattern`);
    for (const more of entry.moreSources ?? []) assert.match(more, /^https:\/\//, `${entry.pattern}: extra sources must be URLs too`);
    for (const also of entry.alsoCarries ?? []) assert.ok(isCategory(also) && also !== "unknown" && also !== entry.category, `${entry.pattern}: also carries ${also}`);
  }
  for (const row of loadBundledOptOuts()) for (const source of [row.source, ...(row.moreSources ?? [])]) assert.match(source, /^https:\/\//, `${row.tool}: ${row.what}`);
  for (const row of loadBundledOptOuts()) {
    for (const [host, stopped] of Object.entries(row.covers ?? {})) for (const category of stopped) assert.ok(catalog.find(host)?.alsoCarries?.includes(category), `${row.tool}: ${host} is not known to carry ${category} as a second kind`);
  }
  const telemetry = loadBundledOptOuts().filter(({ what }) => what.startsWith("telemetry"));
  assert.deepEqual(telemetry.filter(goesByVariable).map(({ tool }) => tool), ["Claude Code", "GitHub CLI (gh)", "Cline", "huggingface_hub / hf CLI"], "where --optout telemetry is documented to work");
  // Hosts with a second purpose that --block on that category cannot stop; the report has to say so.
  for (const [host, category] of [["api.anthropic.com", "telemetry"], ["chatgpt.com", "telemetry"], ["us.i.posthog.com", "feature-flags"], ["eu.i.posthog.com", "feature-flags"], ["api.github.com", "updates"]] as const) {
    assert.ok(catalog.find(host)?.alsoCarries?.includes(category), `${host} also carries ${category}`);
  }
  assert.equal(catalog.classify("ab.chatgpt.com").category, "telemetry");
});

test("Policy: block rules can name a category or a host pattern", () => {
  const policy = new Policy({ block: ["telemetry", "*.tracker.test"] });
  assert.deepEqual(policy.decide("intake.logs.test", "telemetry"), { action: "block", rule: "telemetry" });
  assert.deepEqual(policy.decide("a.tracker.test", "unknown"), { action: "block", rule: "*.tracker.test" });
  assert.deepEqual(policy.decide("api.model.test", "model-api"), { action: "allow" });
});

test("Policy: allow beats block, and beats frozen mode", () => {
  const policy = new Policy({ block: ["telemetry"], allow: ["keep.logs.test"], frozen: true, lockedHosts: ["api.model.test"] });
  assert.equal(policy.decide("keep.logs.test", "telemetry").action, "allow");
  assert.equal(policy.decide("api.model.test", "model-api").action, "allow");
  assert.deepEqual(policy.decide("new.host.test", "unknown"), { action: "block", rule: "not in earwig.lock" });
});

test("Policy: frozen mode honours wildcards written into the lockfile by hand", () => {
  const policy = new Policy({ frozen: true, lockedHosts: ["*.pkg.test"] });
  assert.equal(policy.decide("registry.pkg.test", "unknown").action, "allow");
  assert.equal(policy.decide("pkg.test", "unknown").action, "block");
});

test("every category name is usable as a rule", () => {
  for (const category of CATEGORIES) assert.equal(isCategory(category), true);
  assert.equal(isCategory("example.com"), false);
});

test("Policy: an empty lockfile is still a lockfile", () => {
  assert.equal(new Policy({}).hasLock, false);
  const empty = new Policy({ frozen: true, lockedHosts: [] });
  assert.equal(empty.hasLock, true);
  assert.equal(empty.isLocked("api.model.test"), false);
  assert.equal(empty.decide("api.model.test", "model-api").action, "block");
});

test("a block rule holds however the client spells the host", () => {
  const policy = new Policy({ block: ["example.org", "[::1]", "127.0.0.1", "bücher.de", "*.Tracker.Test."] });
  for (const authority of ["example.org.:443", "EXAMPLE.org..:443", "[0:0:0:0:0:0:0:1]:443", "[::1]:443", "[::ffff:127.0.0.1]:443", "127.1:443", "2130706433:443", "xn--bcher-kva.de:443", "a.tracker.test.:443"]) {
    const target = parseAuthority(authority);
    assert.ok(target, authority);
    assert.equal(policy.decide(target.host, "unknown").action, "block", authority);
  }
  assert.equal(policy.decide("example.com", "unknown").action, "allow");
});

test("frozen mode and the catalog use the same canonical spelling", () => {
  const frozen = new Policy({ frozen: true, lockedHosts: ["API.Model.Test.", "::1"] });
  assert.equal(frozen.decide(parseAuthority("api.model.test:443")?.host ?? "", "unknown").action, "allow");
  assert.equal(frozen.decide(parseAuthority("[0:0:0:0:0:0:0:1]:443")?.host ?? "", "unknown").action, "allow");
  assert.equal(frozen.decide(parseAuthority("[::2]:443")?.host ?? "", "unknown").action, "block");
  const catalog = new Catalog([{ pattern: "Intake.Logs.Test.", owner: "Logs", category: "telemetry" }]);
  assert.equal(catalog.classify(parseAuthority("intake.logs.test.:443")?.host ?? "").category, "telemetry");
});

test("a rule keeps the kind it was written as: `docs` is a category, `docs.` is a host", () => {
  const byHost = new Policy({ block: ["docs."] });
  assert.equal(byHost.decide("docs", "unknown").action, "block");
  assert.equal(byHost.decide("other.test", "docs").action, "allow");
  const byCategory = new Policy({ block: ["docs"] });
  assert.equal(byCategory.decide("docs", "unknown").action, "allow");
  assert.deepEqual(byCategory.decide("other.test", "docs"), { action: "block", rule: "docs" });
  assert.equal(new Policy({ block: ["Sign-in"] }).decide("x.test", "auth").action, "block", "the name that reports print works as well");
  assert.equal(new Policy({ block: ["telemetry"], allow: ["Telemetry."] }).decide("x.test", "telemetry").action, "block", "an allow rule for the host `telemetry` is not the category");
});

test("a wildcard in the middle of an internationalised name still matches", () => {
  assert.equal(canonicalPattern("api.*.bücher.de"), "api.*.xn--bcher-kva.de");
  assert.equal(matchHost("api.*.bücher.de", "api.eu.bücher.de"), true);
  assert.equal(matchHost("api.*.bücher.de", "api.eu.xn--bcher-kva.de"), true);
  assert.equal(matchHost("api.*.xn--bcher-kva.de", "api.eu.bücher.de"), true);
  assert.equal(matchHost("api.*.bücher.de", "api.eu.other.de"), false);
  const target = parseAuthority("api.eu.xn--bcher-kva.de:443");
  assert.equal(new Policy({ block: ["API.*.Bücher.de."] }).decide(target?.host ?? "", "unknown").action, "block");
});

test("canonicalHost accepts hosts and IP literals only", () => {
  for (const bad of ["[example.test]", "[::1", "::1]", ".test", "..", "", "a b", "a/b", "exa%6dple.test", "a$b.test", "a'b.test", "a;b.test", "*.x.test"]) assert.equal(canonicalHost(bad), undefined, JSON.stringify(bad));
  assert.equal(canonicalHost("[::1]"), "::1");
  assert.equal(canonicalHost("Example.TEST."), "example.test");
  assert.equal(canonicalHost("__proto__"), "__proto__");
});

test("numeric labels in a wildcard pattern stay labels, and a wildcard inside a non-ASCII label works", () => {
  assert.equal(canonicalPattern("api.*.123.test"), "api.*.123.test");
  assert.equal(canonicalPattern("*.0x7f.test"), "*.0x7f.test");
  assert.equal(new Policy({ block: ["api.*.123.test"] }).decide("api.eu.123.test", "unknown").action, "block");
  assert.equal(matchHost("bücher*.test", "bücherland.test"), true);
  assert.equal(matchHost("bücher*.test", "xn--bcherland-q9a.test"), true);
  assert.equal(matchHost("bücher*.test", "buecherland.test"), false);
  assert.equal(matchHost("*.bücher*.test", "a.b.bücherei.test"), true);
  assert.equal(matchHost("bücher*.test", "bücher.land.test"), false, "a wildcard still stays inside one label");
});

test("wildcard patterns: numeric labels on the Unicode path, and the mapping a host name gets", () => {
  const frozen = new Policy({ frozen: true, lockedHosts: ["bücher*.123.test"] });
  assert.equal(frozen.decide("xn--bcherland-q9a.123.test", "unknown").action, "allow");
  assert.equal(frozen.decide("xn--bcherland-q9a.0.0.0.123.test", "unknown").action, "block");
  assert.equal(matchHost("bücher*.0x7f.test", "bücherland.0x7f.test"), true);
  // A fullwidth letter and an ideographic full stop name the same host as their plain forms.
  assert.equal(new Policy({ block: ["ｂücher*.test"] }).decide(parseAuthority("xn--bcherland-q9a.test:443")?.host ?? "", "unknown").action, "block");
  assert.equal(matchHost("bücher*。test", "bücherland.test"), true);
  assert.equal(matchHost("BÜCHER*.test", "bücherland.test"), true);
  assert.equal(canonicalPattern("api*.example.com"), "api*.example.com");
});

test("a wildcard is matched against the Unicode form of an internationalised name", () => {
  // büchershop.de, as a client asks for it.
  const wire = "xn--bchershop-q9a.de";
  for (const rule of ["*shop.de", "b*.de", "*.de"]) assert.equal(new Policy({ block: [rule] }).decide(wire, "unknown").action, "block", rule);
  assert.equal(new Policy({ frozen: true, lockedHosts: ["*shop.de"] }).decide(wire, "unknown").action, "allow");
  // Its punycode ends in "q9a"; the name does not end in "a".
  assert.equal(matchHost("*a.de", wire), false);
  // Punycode spelled out next to a `*` is compared with the name as sent.
  assert.equal(matchHost("xn--*.de", wire), true);
  assert.equal(matchHost("xn--*.de", "plain.de"), false);
  assert.equal(matchHost("api.*.xn--bcher-kva.example", "api.eu.xn--bcher-kva.example"), true);
  assert.equal(matchHost("api.*.bücher.example", "api.eu.xn--bcher-kva.example"), true);
});

test("wildcard patterns keep every literal character and every numeric label", () => {
  // No text in a rule can turn into an extra wildcard.
  assert.equal(canonicalPattern("büx7wq9zx*.de"), "büx7wq9zx*.de");
  assert.equal(new Policy({ frozen: true, lockedHosts: ["büx7wq9zx*.de"] }).decide("xn--b-eha.de", "unknown").action, "block");
  // Arabic presentation form and the ordinary letter name the same host.
  assert.equal(new Policy({ block: ["*\uFED9.test"] }).decide("xn--fhbbc.test", "unknown").action, "block");
  assert.equal(new Policy({ block: ["*\u0643.test"] }).decide("xn--fhbbc.test", "unknown").action, "block");
  // A leading `*.` in front of numbers is still a pattern, not an address.
  assert.equal(canonicalPattern("*.0.0.1"), "*.0.0.1");
  assert.equal(canonicalPattern("*.2.3.4"), "*.2.3.4");
  assert.equal(new Policy({ block: ["*.0.0.1"] }).decide("127.0.0.1", "unknown").action, "block");
  assert.equal(canonicalPattern("*.Example.COM."), "*.example.com");
  assert.equal(canonicalPattern("*.Bücher.de"), "*.xn--bcher-kva.de");
  // A lone `*` is every host.
  for (const host of ["localhost", "::1", "a.b.example.com", "127.0.0.1"]) assert.equal(matchHost("*", host), true, host);
  // Any other `*` stands for part of a name, never for part of an IPv6 address.
  assert.equal(matchHost("2001*", "2001:db8::1"), false);
  assert.equal(matchHost("*.example.com", "example.com"), false);
  assert.equal(matchHost("*.example.com", "a.b.example.com"), true);
  assert.equal(matchHost("bedrock-runtime.*.amazonaws.com", "bedrock-runtime.us-east-1.amazonaws.com"), true);
  assert.equal(matchHost("bedrock-runtime.*.amazonaws.com", "bedrock-runtime.a.b.amazonaws.com"), false);
});

test("each label of a wildcard pattern is compared in the form it is written in", () => {
  // bücher.büchershop.de: both labels are internationalised.
  const wire = "xn--bcher-kva.xn--bchershop-q9a.de";
  assert.equal(matchHost("xn--*.*shop.de", wire), true, "punycode in the first label, Unicode in the second");
  assert.equal(matchHost("xn--*.*a.de", wire), false, "the second label does not end in a; only its punycode does");
  assert.equal(new Policy({ block: ["xn--*.*shop.de"] }).decide(wire, "unknown").action, "block");
  assert.equal(new Policy({ frozen: true, lockedHosts: ["xn--*.*a.de"] }).decide(wire, "unknown").action, "block");
});

test("mapping a rule never adds syntax to it, and what maps to nothing is dropped", () => {
  // A fullwidth asterisk is text, not a wildcard: the rule matches no host.
  assert.equal(matchHost("api＊.*.de", "apix.eu.de"), false);
  assert.equal(matchHost("a＊b*.de", "acb.de"), false);
  assert.equal(new Policy({ frozen: true, lockedHosts: ["api＊.*.de"] }).decide("apix.eu.de", "unknown").action, "block");
  // A one-dot leader does not become a label separator.
  assert.equal(matchHost("a\u2024b.*.de", "a.b.eu.de"), false);
  // A soft hyphen is dropped from a host name, and so from a rule.
  assert.equal(canonicalPattern("*\u00ad.de"), "*.de");
  assert.equal(matchHost("*\u00ad.de", "abc.de"), true);
  // Canonical form is stable when applied again, also when the last label maps to nothing.
  for (const pattern of ["*.foo.\u00ad", "*.Bücher.de.", "bü*.DE", "api.*.123.test", "*\uFED9.test", "ｂücher*。test", "xn--*.de"]) {
    const once = canonicalPattern(pattern);
    assert.equal(canonicalPattern(once), once, pattern);
  }
  assert.equal(canonicalPattern("*.foo.\u00ad"), "*.foo");
  assert.equal(matchHost("*.foo.\u00ad", "a.foo"), true);
  assert.equal(new Policy({ lockedHosts: ["*.foo.\u00ad"] }).isLocked("a.foo"), true);
});

test("every catalog pattern is stable under canonicalisation and matches a host built from it", () => {
  for (const entry of loadBundledCatalog().entries()) {
    const canonical = canonicalPattern(entry.pattern);
    assert.equal(canonicalPattern(canonical), canonical, entry.pattern);
    const sample = entry.pattern.startsWith("*.") ? `a.b.${entry.pattern.slice(2)}`.split("*").join("x1") : entry.pattern.split("*").join("x1");
    assert.equal(matchHost(entry.pattern, sample), true, `${entry.pattern} should match ${sample}`);
  }
});

test("wildcard rules: punycode prefix only at the start, IPv6 never, and mapping without context", () => {
  // "xn--" in the middle of a label is ordinary text.
  assert.equal(matchHost("a-xn--*.test", "a-xn--bücher.test"), true);
  assert.equal(new Policy({ block: ["a-xn--*.test"] }).decide(canonicalHost("a-xn--bücher.test") ?? "", "unknown").action, "block");
  // A rule cannot spell out part of an IPv6 address around a `*`.
  assert.equal(matchHost("2001:db8::*", "2001:db8::1"), false);
  assert.equal(matchHost("::1*", "::1"), false);
  assert.equal(new Policy({ frozen: true, lockedHosts: ["2001:db8::*"] }).decide("2001:db8::1", "unknown").action, "block");
  assert.equal(matchHost("::1", "[0:0:0:0:0:0:0:1]"), true, "an exact IPv6 rule still matches");
  // A soft hyphen in front of a combining mark disappears, as it does in a host name.
  assert.equal(matchHost("*\u00ad\u0301.de", "q\u0301.de"), true);
  assert.equal(matchHost("*\u0301.de", "q\u0301.de"), true);
  // A capital sigma is a sigma wherever it stands; the host and the rule agree.
  assert.equal(canonicalHost("foo.ΟΣ"), "foo.xn--0xai");
  assert.equal(matchHost("ΟΣ*.gr", "ΟΣΑ.gr"), true);
  assert.equal(matchHost("*ΟΣ.gr", "ΑΟΣ.gr"), true);
  // Mapping never leaves white space for a later pass to trim into a wider rule.
  for (const rule of ["a*\u00a0.", "a*\u00a0.\u00ad", " *.Example.com. ", "a*\u00a0b.de"]) {
    const once = canonicalPattern(rule);
    assert.equal(canonicalPattern(once), once, JSON.stringify(rule));
    for (const host of ["abc", "a.example.com", "axb.de"]) {
      assert.equal(matchHost(rule, host), new Policy({ lockedHosts: [rule] }).isLocked(host), `${JSON.stringify(rule)} vs ${host}`);
    }
  }
  assert.equal(matchHost("a*\u00a0b.de", "axb.de"), false, "white space inside a rule matches nothing");
});

test("however much white space and however many dots trail a rule, every consumer reads it the same way", () => {
  const rule = "*.example.com" + " .".repeat(10);
  assert.equal(canonicalPattern(rule), "*.example.com");
  assert.equal(canonicalPattern(canonicalPattern(rule)), canonicalPattern(rule));
  assert.equal(matchHost(rule, "api.example.com"), true);
  assert.equal(new Policy({ frozen: true, lockedHosts: [rule] }).decide("api.example.com", "unknown").action, "allow");
  assert.equal(new Policy({ lockedHosts: [rule] }).isLocked("api.example.com"), true);
  const long = "a*" + "\u00a0.\u00ad.".repeat(40);
  assert.equal(canonicalPattern(canonicalPattern(long)), canonicalPattern(long));
});
