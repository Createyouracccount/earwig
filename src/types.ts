/** Purpose categories a host can be filed under. `unknown` means "not in the catalog". */
export const CATEGORIES = [
  "model-api",
  "auth",
  "mcp",
  "telemetry",
  "error-reporting",
  "feature-flags",
  "updates",
  "package-registry",
  "code-host",
  "cdn",
  "docs",
  "other",
  "unknown",
] as const;

export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  "model-api": "Model API",
  auth: "Sign-in",
  mcp: "MCP",
  telemetry: "Telemetry",
  "error-reporting": "Error reporting",
  "feature-flags": "Feature flags",
  updates: "Updates",
  "package-registry": "Package registries",
  "code-host": "Code hosts",
  cdn: "CDN",
  docs: "Docs",
  other: "Other known hosts",
  unknown: "Not in catalog",
};

export function isCategory(value: string): value is Category {
  return (CATEGORIES as readonly string[]).includes(value);
}

/** One row of the host catalog. Every shipped row carries a `source` URL. */
export interface CatalogEntry {
  /** Exact hostname, or `*.example.com` for any subdomain of example.com. */
  pattern: string;
  owner: string;
  category: Category;
  /** Other kinds of traffic that the source says share this host. A rule for one of them does not cover the host. */
  alsoCarries?: Category[];
  note?: string;
  source?: string;
  /** Further pages, for a note that says more than the first source covers. */
  moreSources?: string[];
  /** Present only when the source is not the vendor's own page or does not say what the host is for. */
  confidence?: "medium" | "low";
}

export interface Classification {
  category: Category;
  alsoCarries?: Category[];
  owner?: string;
  note?: string;
  source?: string;
}

/** The process that opened a connection, as far as earwig could tell. */
export interface ProcRef {
  pid: number;
  /** Short, argument-free name such as `curl` or `node context7-mcp`. */
  label: string;
  /** Labels from the wrapped command down to this process. */
  chain: string[];
}

type Action = "allow" | "block";

export interface Verdict {
  action: Action;
  /** The rule that produced a block. */
  rule?: string;
}

/** First line of every session file. */
export interface SessionHeader {
  type: "session";
  v: 1;
  id: string;
  startedAt: string;
  /** Name of the wrapped program only. Arguments are never stored: they can hold prompts or secrets. */
  command: string;
  earwig: string;
  platform: string;
  /** False when nothing looked for connections around the proxy (switched off, or not available here). Absent in older recordings. */
  directScan?: boolean;
  /** True when loopback traffic was sent through the proxy too, and so is judged like any other. */
  proxyLocalhost?: boolean;
  /** True with --enforce: the system refuses connections to other machines that go around earwig. */
  enforced?: boolean;
  /** Categories that were refused with --block. */
  blockedCategories?: Category[];
  /** Categories that programs were told to turn off themselves, with --optout. */
  optedOut?: Category[];
  /** earwig's own process id, which tells a session that is still running from one that was cut short. */
  pid?: number;
}

/** A CONNECT tunnel is one connection. Plaintext HTTP is recorded as one connection per request. */
export interface OpenEvent {
  type: "open";
  id: number;
  /** Milliseconds since the session started. */
  t: number;
  host: string;
  port: number;
  /** `tunnel` is an opaque CONNECT tunnel (normally TLS); `http` is a plaintext request. */
  scheme: "tunnel" | "http";
  action: Action;
  rule?: string;
  category: Category;
  alsoCarries?: Category[];
  owner?: string;
  proc?: ProcRef;
  /** Tunnels only: true when the TCP connection towards the host was made before this event was written. */
  dialed?: boolean;
}

/** Written when the process behind a connection was found only after its open event had to be written. */
export interface ProcEvent {
  type: "proc";
  id: number;
  proc: ProcRef;
}

export interface CloseEvent {
  type: "close";
  id: number;
  t: number;
  /** Bytes the client sent. */
  up: number;
  /** Bytes the client received. */
  down: number;
  error?: string;
  /** True when no connection to the host was ever established (DNS failure, refusal, timeout). */
  failed?: boolean;
  /** True for a plaintext request that a parent proxy answered with an error or not at all: it may or may not have passed it on. */
  unconfirmed?: boolean;
  /** True for a plaintext request that went, readable, to a parent proxy but not to the host. The byte counts stay zero: they are what the host got. */
  leftMachine?: boolean;
}

/**
 * A TCP connection that a process under the wrapped command made around earwig, found by looking
 * at the sockets it holds. Written once per process and remote endpoint.
 */
export interface DirectEvent {
  type: "direct";
  t: number;
  /** Remote IP address. There is no host name: the program never told earwig one. */
  remote: string;
  port: number;
  proc?: ProcRef;
}

/** An attempt to reach the network without earwig that the system refused, because of --enforce. */
export interface RefusedEvent {
  type: "refused";
  t: number;
  /** `lookup` is a question to the system's own resolver. */
  kind: "connection" | "lookup";
  /** Where it was going, if the system says. It never says the address. */
  port?: number;
  /** The name in a lookup, where earwig was asked for it (Linux). */
  host?: string;
  /** At least this many: repeats that follow each other closely are left out. */
  count: number;
  /** Linux only counts attempts to reach an address, and does not say whose they were. */
  proc?: ProcRef;
}

/** Written when a program of the session turned out to be an agent that keeps a record of its own on this machine. */
export interface AgentEvent {
  type: "agent";
  t: number;
  agent: "claude-code";
  /** The agent's name for its session, which leads to the record. */
  record: string;
}

export interface EndEvent {
  type: "end";
  t: number;
  exitCode: number | null;
  signal?: string;
  /** How often earwig looked for connections around the proxy, and how often it could not. */
  looks?: number;
  looksFailed?: number;
  /** Connections that attached sessions had made themselves before they came through earwig. */
  earlier?: number;
  /** True when the system's report on refused attempts broke off, so some may be missing. */
  refusalsIncomplete?: boolean;
  /** Processes that the command started and that were still running when earwig ended. */
  leftRunning?: number;
}

export type SessionEvent = SessionHeader | OpenEvent | ProcEvent | CloseEvent | DirectEvent | RefusedEvent | AgentEvent | EndEvent;
