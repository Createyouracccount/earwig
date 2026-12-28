import { isIP } from "node:net";
import { endianness } from "node:os";
import { domainToASCII, domainToUnicode } from "node:url";

/**
 * The one spelling of a host, so that a rule cannot be dodged by writing `Example.COM.`,
 * `[::ffff:127.0.0.1]` or `bücher.de` another way. Rules, catalog rows, lockfile entries
 * and the names clients ask for all pass through here first. Undefined for anything that
 * is not a host name or an IP literal.
 */
export function canonicalHost(raw: string): string | undefined {
  let text = lowerAscii(raw.trim());
  if (text.startsWith("[") || text.endsWith("]")) {
    // Brackets are for IPv6 literals only.
    if (!text.startsWith("[") || !text.endsWith("]") || !text.includes(":")) return undefined;
    text = text.slice(1, -1);
  }
  // Trailing dots only mark a name as fully qualified.
  text = text.replace(/\.+$/, "");
  // Nothing that could make the URL parser below read something other than a host.
  if (!text || text.length > 253 || /[\s/@?#\\%[\]]/.test(text) || text.includes("..")) return undefined;
  let hostname: string;
  try {
    // The WHATWG URL parser expands short and hexadecimal IPv4, compresses IPv6 and turns Unicode into punycode.
    hostname = new URL(`http://${text.includes(":") ? `[${text}]` : text}/`).hostname;
  } catch {
    return undefined;
  }
  if (hostname.startsWith("[")) {
    const v6 = hostname.slice(1, -1);
    // ::ffff:7f00:1 is 127.0.0.1 reached through an IPv6 socket.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
    if (!mapped) return isIP(v6) === 6 ? v6 : undefined;
    const high = parseInt(mapped[1] as string, 16);
    const low = parseInt(mapped[2] as string, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  hostname = hostname.replace(/\.+$/, "");
  // Names end up in terminals, lockfiles and HTML reports, so only the characters of a real DNS name are accepted.
  if (!hostname || !/^[a-z0-9._-]+$/.test(hostname) || hostname.includes("..") || hostname.startsWith(".")) return undefined;
  return hostname;
}

/** True for the names and addresses of this machine, and for the "any" address, which connects to it. */
export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::" || host === "0.0.0.0" || (isIP(host) === 4 && host.startsWith("127."));
}

/** The host in text that says more than a host: a URL, `host:port` or `host/path`. Undefined when there is none. */
export function hostWithin(text: string): string | undefined {
  const authority = text.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[/?#].*$/s, "").replace(/^.*@/, "");
  return canonicalHost(authority) ?? canonicalHost(authority.replace(/:\d*$/, ""));
}

/**
 * Lowercases A to Z only and leaves other letters to the IDNA mapping. `toLowerCase()` turns a
 * capital sigma at the end of a word into a final sigma, which changes the host a rule names.
 */
export function lowerAscii(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/** Mapping must not hand a rule new syntax: a fullwidth asterisk maps to `*`. Such text is kept as written, which matches no host. */
function withoutNewSyntax(mapped: string, written: string): string {
  return /[*.\s]/.test(mapped) ? written : mapped;
}

/** One DNS label in ASCII. Converted with `.a` after it, because `123` or `0x7f` alone would be read as an IPv4 address. */
function asciiLabel(label: string): string {
  const ascii = domainToASCII(`${label}.a`);
  return ascii.endsWith(".a") ? withoutNewSyntax(ascii.slice(0, -2), label) : label;
}

const ASCII_ONLY = /^[\x00-\x7f]*$/;

/**
 * A label that contains a `*`. The text between the stars gets the mapping a host name gets,
 * piece by piece. It stays in Unicode: with a `*` in it, a label has no punycode form.
 */
function wildcardLabel(label: string): string {
  if (ASCII_ONLY.test(label)) return label;
  return label.split("*").map(mappedPiece).join("*");
}

function mappedPiece(piece: string): string {
  if (ASCII_ONLY.test(piece)) return piece;
  // The mapping may leave nothing: a soft hyphen is dropped.
  let mapped = domainToUnicode(domainToASCII(`${piece}.a`));
  if (mapped.endsWith(".a")) return withoutNewSyntax(mapped.slice(0, -2), piece);
  // A piece from the middle of a label can start with a combining mark. A letter in front makes it a label.
  mapped = domainToUnicode(domainToASCII(`a${piece}.a`));
  if (mapped.startsWith("a") && mapped.endsWith(".a")) return withoutNewSyntax(mapped.slice(1, -2), piece);
  // Otherwise the closest equivalent: composed forms, lowercase letter by letter, without the characters IDNA ignores.
  const fallback = [...piece.normalize("NFKC")].map((c) => c.toLowerCase()).join("").replace(/[\u00ad\u034f\u180b-\u180d\u200b\u2060\ufe00-\ufe0f\ufeff]/g, "");
  return withoutNewSyntax(fallback, piece);
}

/**
 * Canonical form of a rule, catalog pattern or lockfile entry. An exact host is
 * canonicalised whole. In a pattern with a `*`, labels without one become ASCII and labels
 * with one stay in Unicode. catalog.ts compares each label in the form it is written in.
 *
 * The steps are repeated until nothing changes, because one can uncover work for the next:
 * a last label that maps to nothing leaves a dot at the end.
 */
export function canonicalPattern(raw: string): string {
  let pattern = raw;
  // Every step shortens the text or puts it in its one mapped form, so this settles. The set makes sure that it cannot go round.
  const seen = new Set<string>();
  while (!seen.has(pattern)) {
    seen.add(pattern);
    pattern = canonicalPatternOnce(pattern);
  }
  return pattern;
}

function canonicalPatternOnce(raw: string): string {
  // IDNA treats these full stops as label separators too. White space and dots after the last label mean nothing.
  const text = lowerAscii(raw.trim()).replace(/[\u3002\uff0e\uff61]/g, ".").replace(/[\s.]+$/, "");
  if (!text.includes("*")) return canonicalHost(text) ?? text;
  return text
    .split(".")
    .map((label) => (label.includes("*") ? wildcardLabel(label) : asciiLabel(label)))
    .join(".")
    .replace(/[\s.]+$/, "");
}

/**
 * Decodes an address from /proc/net/tcp or tcp6: 32-bit words in the machine's own byte order,
 * so `0100007F` is 127.0.0.1 on a little-endian machine. IPv4-mapped IPv6 comes back as IPv4.
 */
export function decodeProcAddress(hex: string, littleEndian = endianness() === "LE"): string | undefined {
  if (!/^([0-9a-f]{8}|[0-9a-f]{32})$/i.test(hex)) return undefined;
  const bytes: number[] = [];
  for (let word = 0; word < hex.length; word += 8) {
    const wordBytes = [0, 2, 4, 6].map((i) => parseInt(hex.slice(word + i, word + i + 2), 16));
    bytes.push(...(littleEndian ? wordBytes.reverse() : wordBytes));
  }
  if (bytes.length === 4) return bytes.join(".");
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((bytes[i] as number) << 8) | (bytes[i + 1] as number)).toString(16));
  return canonicalHost(groups.join(":"));
}
