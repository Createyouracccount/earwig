import http from "node:http";
import net from "node:net";
import { type Dialing, dialTcp, requestTunnel } from "./dial.js";
import { canonicalHost } from "./host.js";
import { Relay, pour, type RelayOptions } from "./relay.js";
import type { Classification, CloseEvent, OpenEvent, ProcEvent, ProcRef, Verdict, Category } from "./types.js";

interface Target {
  host: string;
  port: number;
}

/** Parses `host:port`, `[v6]:port` or a bare host. The host comes back in canonical spelling (see host.ts). Undefined for anything else. */
export function parseAuthority(authority: string, defaultPort = 443): Target | undefined {
  const text = authority.trim();
  if (!text || /[\s/@]/.test(text)) return undefined;
  let hostText: string;
  let portText: string | undefined;
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end < 0) return undefined;
    hostText = text.slice(1, end);
    if (!hostText.includes(":")) return undefined; // Brackets are for IPv6 literals only.
    const rest = text.slice(end + 1);
    if (rest && !rest.startsWith(":")) return undefined;
    portText = rest ? rest.slice(1) : undefined;
  } else {
    const colon = text.lastIndexOf(":");
    if (colon >= 0 && text.indexOf(":") !== colon) return undefined; // Unbracketed IPv6 is ambiguous.
    hostText = colon >= 0 ? text.slice(0, colon) : text;
    portText = colon >= 0 ? text.slice(colon + 1) : undefined;
  }
  if (portText !== undefined && !/^\d{1,5}$/.test(portText)) return undefined;
  const port = portText === undefined ? defaultPort : Number(portText);
  if ((portText !== undefined && port < 1) || port > 65535) return undefined;
  // One spelling per host, so that another one cannot slip past a rule or miss a catalog row.
  const host = canonicalHost(hostText);
  return host ? { host, port } : undefined;
}

/** What the proxy needs from its owner. */
interface ProxyHooks {
  classify(host: string): Classification;
  decide(host: string, category: Category): Verdict;
  /** Resolves the process behind a client source port. May be slow or fail; the proxy never waits long. */
  attribute?(clientPort: number): Promise<ProcRef | undefined>;
  emit(event: OpenEvent | CloseEvent | ProcEvent): void;
  /** Milliseconds since the session started. */
  now(): number;
}

/** Parent proxies to chain through: one for CONNECT tunnels (HTTPS), one for plaintext HTTP requests. */
export interface Upstreams {
  tunnel?: URL;
  http?: URL;
  /** Destinations that the user's own NO_PROXY says to reach directly. */
  bypass?: (host: string, port: number) => boolean;
}

export interface ProxyOptions {
  hooks: ProxyHooks;
  upstream?: Upstreams;
  connectTimeoutMs?: number;
  /** How long process attribution may delay a connection. */
  attributionTimeoutMs?: number;
}

/** `Proxy-Authorization` value for a parent proxy URL that carries credentials. Never throws. */
export function proxyAuth(via: URL | undefined): string | undefined {
  if (!via?.username) return undefined;
  // A password such as "50%off" parses as a URL but is not valid percent-encoding; use it as written.
  const decode = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  return `Basic ${Buffer.from(`${decode(via.username)}:${decode(via.password)}`).toString("base64")}`;
}

/** Where to open a socket for a parent proxy. `URL.hostname` keeps the brackets of an IPv6 literal. */
function parentAddress(via: URL): { host: string; port: number } {
  return { host: via.hostname.replace(/^\[|\]$/g, ""), port: Number(via.port) || 80 };
}

// Headers that describe one hop and must not be forwarded.
const HOP_BY_HOP = ["proxy-connection", "proxy-authorization", "proxy-authenticate", "connection", "keep-alive", "te", "trailer", "upgrade"];

// The same for replies. Node re-frames the body itself.
const RESPONSE_HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "trailer", "upgrade"];

const SHUTDOWN = "session ended";

/** Path and query of an absolute-form request target (`http://host/path?query`), exactly as written. Undefined when it does not have that shape. */
export function rawPathOf(requestTarget: string): string | undefined {
  const rest = /^[a-z][a-z0-9+.-]*:\/\/[^/\\?#]*([^#]*)/i.exec(requestTarget)?.[1];
  if (rest === undefined) return undefined;
  if (rest === "") return "/";
  if (rest.startsWith("?")) return `/${rest}`;
  return rest.startsWith("/") ? rest : undefined;
}

/** A message for anything that can be thrown, which need not be an Error. */
function errorText(thrown: unknown): string {
  try {
    return thrown instanceof Error ? String(thrown.message) : String(thrown);
  } catch {
    return "unknown error"; // Some objects cannot be turned into text at all.
  }
}

/** Request and header limits. Node's 16 kB turns away what servers and clients accept from each other directly. */
const MAX_HEAD = 256 * 1024;

/** How long close() waits for process names that were still being looked up. */
const LATE_NAMES_MS = 1000;

/** Closes a client's connection once everything written is out. Node calls the client's own `destroySoon` for that, which `forward` makes wait for an upload. */
const closeWhenWritten = (client: net.Socket): void => net.Socket.prototype.destroySoon.call(client);

/** How long a server may take nothing of an upload whose client has left. */
const STALLED_MS = 60_000;

/**
 * Puts the first line of a proxied request in ASCII: the host becomes punycode, the rest
 * percent-encoded. Clients may send UTF-8 (the curl that ships with macOS does), which servers
 * accept and Node's HTTP parser does not. What is not a readable request is returned as is.
 */
export function asciiRequest(received: Buffer): Buffer {
  const lineEnd = received.indexOf(10);
  if (lineEnd < 0) return received;
  const line = received.subarray(0, lineEnd);
  if (line.every((byte) => byte < 0x80)) return received;
  const match = /^([A-Z]+) (?:([a-z][a-z0-9+.-]*:\/\/))?([^\s/?#]+)(\S*)( HTTP\/1\.[01]\r?)$/i.exec(line.toString("latin1"));
  if (!match) return received;
  const [, method, scheme = "", authority = "", rest = "", version] = match;
  const target = parseAuthority(Buffer.from(authority, "latin1").toString("utf8"), 0);
  // Port 0 means "none given"; it is left out again.
  if (!target) return received;
  const host = authorityOf(target.host, target.port);
  const path = rest.replace(/[\x80-\xff]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return Buffer.concat([Buffer.from(`${method} ${scheme}${host}${path}${version}`, "latin1"), received.subarray(lineEnd)]);
}

function authorityOf(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}${port ? `:${port}` : ""}`;
}

/** A complete response written straight to a socket, for connections Node's HTTP server does not handle. */
function rawReply(status: string, headers: readonly string[] = [], body = ""): string {
  return [`HTTP/1.1 ${status}`, ...headers, ...(body ? ["Content-Type: text/plain", `Content-Length: ${Buffer.byteLength(body)}`] : []), "Connection: close", "", body].join("\r\n");
}

const UPSTREAM_FAILED = "X-Earwig: upstream-failed";

/** The verdict on one request, and the id of the record opened for it. */
interface Admission {
  id: number;
  verdict: Verdict;
}

interface PlainOutcome {
  via: URL | undefined;
  status: number | undefined;
  up: number;
  down: number;
  error?: string | undefined;
  unforwardable?: boolean;
}

/**
 * A forward proxy that records where connections go and never looks inside them.
 *
 * HTTPS arrives as `CONNECT host:port` and becomes a TCP tunnel whose bytes are only
 * counted. TLS stays end-to-end between client and server, so earwig cannot read it.
 * Plaintext HTTP gets one record per request, a plaintext WebSocket one record in all.
 *
 * Every accepted request produces exactly one open event and then exactly one close
 * event, also when `close()` cuts it short. "failed" means that no TCP connection towards
 * the host was made. A process name found too late for the open event follows in a
 * `proc` event.
 */
export class EgressProxy {
  /** Accepts every connection, and answers plaintext WebSocket handshakes itself. */
  private readonly server: net.Server;
  /** Parses everything else. It never listens; it is handed connections by `server`. */
  private readonly http: http.Server;
  private readonly hooks: ProxyHooks;
  private readonly upstream: Upstreams;
  private readonly tunnelAuth: string | undefined;
  private readonly httpAuth: string | undefined;
  private readonly connectTimeoutMs: number;
  private readonly attributionTimeoutMs: number;
  private readonly clients = new Set<net.Socket>();
  private readonly outbound = new Set<net.Socket>();
  private readonly dialing = new Set<Dialing>();
  /** Handlers that are still running. close() waits for their bookkeeping. */
  private readonly inFlight = new Set<Promise<void>>();
  /** Callbacks that end an established connection and record its final byte counts. */
  private readonly established = new Set<() => void>();
  /** The process behind each client connection. The requests on one share a lookup. */
  private readonly owners = new WeakMap<net.Socket, Promise<ProcRef | undefined>>();
  private readonly lateNames = new Set<Promise<void>>();
  private readonly relays = new Set<Relay>();
  /** Plaintext requests not yet handed on completely. Their client may be gone already: some send and do not wait. */
  private readonly sending = new Set<http.IncomingMessage>();
  /** The newest plaintext response on each connection. */
  private readonly latest = new WeakMap<net.Socket, http.ServerResponse>();
  /** Connections that `hangUp` is closing. */
  private readonly leaving = new WeakSet<net.Socket>();
  private closing = false;
  private seq = 0;

  constructor(options: ProxyOptions) {
    this.hooks = options.hooks;
    this.upstream = options.upstream ?? {};
    this.tunnelAuth = proxyAuth(this.upstream.tunnel);
    this.httpAuth = proxyAuth(this.upstream.http);
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    this.attributionTimeoutMs = options.attributionTimeoutMs ?? 400;
    // No request timeout: a slow upload is the server's business. No keep-alive timeout either:
    // Node starts that clock when an answer is complete, although the upload may still be going on.
    this.http = http.createServer({ requestTimeout: 0, keepAliveTimeout: 0, maxHeaderSize: MAX_HEAD }, (req, res) => this.run(this.onRequest(req, res)));
    this.http.on("connect", (req, socket, head) => this.run(this.onConnect(req, socket as net.Socket, head)));
    // An undocumented switch of Node. Without it, a client that ends its side after sending gets no answer.
    (this.http as { httpAllowHalfOpen?: boolean }).httpAllowHalfOpen = true;
    this.http.on("clientError", (_error, stream) => {
      const socket = stream as net.Socket;
      if (this.latest.has(socket)) this.hangUp(socket);
      // Not valid HTTP at all: answered once, if the socket is still writable.
      else if (socket.writable) socket.end(rawReply("400 Bad Request"));
      else socket.destroy();
    });
    // Keep-alive probes after a quiet minute, because macOS now and then loses the reset of a client that has gone.
    this.server = net.createServer({ allowHalfOpen: true, noDelay: true, keepAlive: true, keepAliveInitialDelay: 60_000 }, (socket) => this.accept(socket));
  }

  private run(work: Promise<void>): void {
    const tracked = work.catch(() => {}).finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }

  private listeningPort = 0;

  /** Listens on a free loopback port and returns it. With `on`, takes the place of a server that listens already, on the loopback address of another network. */
  listen(on?: net.Server): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      const ready = () => {
        this.server.off("error", reject);
        this.listeningPort = (this.server.address() as net.AddressInfo).port;
        resolve(this.listeningPort);
      };
      if (on) this.server.listen(on, ready);
      // Loopback only: the proxy is never reachable from another machine.
      else this.server.listen(0, "127.0.0.1", ready);
    });
  }

  /** The listening port. It outlives the proxy, because a process lookup that is still running needs it. */
  get port(): number {
    return this.listeningPort;
  }

  get address(): string | undefined {
    return (this.server.address() as net.AddressInfo | null)?.address;
  }

  /** True while a client can still ask or read, or bytes are on their way out. */
  private get busy(): boolean {
    if (this.sending.size > 0) return true;
    for (const relay of this.relays) if (relay.busy) return true;
    for (const client of this.clients) if (!client.destroyed && !client.readableEnded) return true;
    for (const socket of this.outbound) if (!socket.destroyed && socket.writableLength > 0) return true;
    return false;
  }

  /** Changes whenever any byte moves or a connection comes or goes. */
  private get progress(): string {
    let moved = 0;
    for (const socket of [...this.clients, ...this.outbound]) moved += socket.bytesRead + socket.bytesWritten - socket.writableLength;
    return `${this.accepted}|${this.clients.size}|${this.outbound.size}|${moved}`;
  }

  private accepted = 0;

  /**
   * Waits for connections that outlive the wrapped command: data it wrote just before it ended,
   * and background processes it left behind. Returns when they are finished, when nothing has
   * moved for `idleMs`, after `limitMs`, or when `stop` fires. While `expecting` returns true
   * there may be a connection yet to come.
   */
  async drain(options: { idleMs?: number; limitMs?: number; onWaiting?: () => void; stop?: AbortSignal; expecting?: () => boolean } = {}): Promise<"done" | "idle" | "limit" | "stopped"> {
    const { idleMs = 2000, limitMs = 60_000, onWaiting, stop, expecting = () => false } = options;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const started = Date.now();
    // Sockets of a process that has just ended take a moment to be seen closing.
    while (this.busy && Date.now() - started < 250) await pause(10);
    if (!this.busy && !expecting()) return "done";
    let progress = this.progress;
    let changed = Date.now();
    let quietSince = 0;
    let told = false;
    for (;;) {
      if (stop?.aborted) return "stopped";
      await pause(50);
      const now = Date.now();
      if (this.progress !== progress) {
        progress = this.progress;
        changed = now;
      }
      // Between two requests of a script there is a moment with no connection at all.
      if (this.busy || expecting()) quietSince = 0;
      else if ((quietSince ||= now) + 500 <= now) return "done";
      if (now - changed >= idleMs) return "idle";
      if (now - started >= limitMs) return "limit";
      if (!told && this.busy && now - started >= 1000) {
        told = true;
        onWaiting?.();
      }
    }
  }

  /** Stops the proxy. When this resolves, every accepted connection has its close event recorded. */
  async close(): Promise<void> {
    this.closing = true;
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    // Records the final byte counts now. The sockets' own close events come too late for a caller reading the log.
    for (const finish of [...this.established]) finish();
    // Ending a dial in progress lets its handler run to its close event.
    for (const dialing of this.dialing) dialing.abort(new Error(SHUTDOWN));
    for (const socket of [...this.clients, ...this.outbound]) socket.destroy();
    await Promise.allSettled([...this.inFlight]);
    if (this.lateNames.size > 0) {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, LATE_NAMES_MS)));
      await Promise.race([Promise.allSettled([...this.lateNames]), limit]);
      clearTimeout(timer);
    }
    this.lateNames.clear();
    this.finished = true;
    await closed;
  }

  /** Set once close() is done: nothing may be recorded after that. */
  private finished = false;

  private accept(socket: net.Socket): void {
    this.accepted += 1;
    this.clients.add(socket);
    socket.once("close", () => this.clients.delete(socket));
    socket.on("error", () => {}); // A client that vanishes is routine.
    socket.setMaxListeners(0); // Each request on it listens, and a client may send many at once.
    let received: Buffer = Buffer.alloc(0);
    const release = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
    };
    const onEnd = () => socket.end(); // It went away without asking for anything.
    const onData = (chunk: Buffer) => {
      received = received.length ? Buffer.concat([received, chunk]) : chunk;
      const first = received[0] as number;
      const lineEnd = received.indexOf(10);
      const isText = first >= 0x41 && first <= 0x5a; // A method. Anything else (a TLS hello, say) Node's parser turns away.
      if (isText && lineEnd < 0 && received.length < MAX_HEAD) return;
      // A WebSocket needs the raw connection, but Node's server would claim every other `Upgrade` request too.
      if (isText && /^GET http:\/\//i.test(received.toString("latin1", 0, 12))) {
        const headEnd = received.indexOf("\r\n\r\n");
        if (headEnd < 0 && received.length < MAX_HEAD) return;
        if (headEnd >= 0 && /\r\nupgrade:[ \t]*websocket[ \t]*(\r\n|$)/i.test(received.toString("latin1", 0, headEnd))) {
          release();
          socket.pause();
          this.run(this.onWebSocket(socket, asciiRequest(received)));
          return;
        }
      }
      release();
      socket.unshift(asciiRequest(received));
      this.http.emit("connection", socket);
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
  }

  /** The process behind a connection. Undefined when finding it takes too long; it is then recorded when it is found. */
  private async attribute(client: net.Socket, id: number): Promise<ProcRef | undefined> {
    const port = client.remotePort;
    if (!this.hooks.attribute || !port) return undefined;
    let owner = this.owners.get(client);
    if (!owner) {
      owner = this.hooks.attribute(port).catch(() => undefined);
      this.owners.set(client, owner);
      // An answer that names nobody is not kept: the next request asks again.
      void owner.then((proc) => proc ?? this.owners.delete(client));
    }
    let timer: NodeJS.Timeout | undefined;
    const late = Symbol("late");
    const timeout = new Promise<typeof late>((resolve) => {
      timer = setTimeout(() => resolve(late), this.attributionTimeoutMs);
    });
    const answer = await Promise.race([owner, timeout]);
    clearTimeout(timer);
    if (answer !== late) return answer;
    const record = owner.then((proc) => {
      this.lateNames.delete(record);
      if (proc && !this.finished) this.hooks.emit({ type: "proc", id, proc });
    });
    this.lateNames.add(record);
    return undefined;
  }

  /** Opens a TCP connection that close() can interrupt. */
  private async open(address: Target): Promise<net.Socket> {
    if (this.closing) throw new Error(SHUTDOWN);
    const dialing = dialTcp(address.host, address.port, this.connectTimeoutMs);
    this.dialing.add(dialing);
    try {
      const socket = await dialing.socket;
      this.outbound.add(socket);
      socket.once("close", () => this.outbound.delete(socket));
      return socket;
    } finally {
      this.dialing.delete(dialing);
    }
  }

  private async openTunnel(target: Target): Promise<net.Socket> {
    const via = this.upstream.bypass?.(target.host, target.port) ? undefined : this.upstream.tunnel;
    const socket = await this.open(via ? parentAddress(via) : target);
    if (via) await requestTunnel(socket, authorityOf(target.host, target.port), this.tunnelAuth, this.connectTimeoutMs);
    return socket;
  }

  private openEvent(id: number, target: Target, scheme: OpenEvent["scheme"], cls: Classification, verdict: Verdict, proc?: ProcRef, dialed = false): OpenEvent {
    const event: OpenEvent = { type: "open", id, t: this.hooks.now(), host: target.host, port: target.port, scheme, action: verdict.action, category: cls.category };
    if (dialed) event.dialed = true;
    if (verdict.rule) event.rule = verdict.rule;
    if (cls.owner) event.owner = cls.owner;
    if (cls.alsoCarries) event.alsoCarries = cls.alsoCarries;
    if (proc) event.proc = proc;
    return event;
  }

  private closeEvent(id: number, up: number, down: number, outcome: { error?: string | undefined; failed?: boolean; unconfirmed?: boolean; leftMachine?: boolean } = {}): CloseEvent {
    const event: CloseEvent = { type: "close", id, t: this.hooks.now(), up, down };
    if (outcome.error) event.error = outcome.error;
    if (outcome.failed) event.failed = true;
    if (outcome.unconfirmed) event.unconfirmed = true;
    if (outcome.leftMachine) event.leftMachine = true;
    return event;
  }

  private plainCloseEvent(id: number, { via, status, up, down, error, unforwardable }: PlainOutcome): CloseEvent {
    if (!via) return this.closeEvent(id, up, down, { error });
    if (status === 407) {
      // Only the parent asks for proxy credentials: the request left this machine in the clear and went no further.
      return this.closeEvent(id, 0, 0, { error: "upstream proxy requires authentication (407)", failed: true, leftMachine: true });
    }
    if (status !== undefined && ((status >= 200 && status < 400) || status === 101) && !unforwardable) return this.closeEvent(id, up, down, { error });
    // The parent was reached, but whether the host was is not knowable: a parent can answer 403
    // or 502 by itself, drop the connection at any point, or relay the host's own error.
    const what = status === undefined ? "no answer came back through the upstream proxy" : `the answer through the upstream proxy was ${status}`;
    return this.closeEvent(id, up, down, { error: `${what}; the host may not have been reached`, unconfirmed: true });
  }

  /** Judges a plaintext request and writes its open event. */
  private async admit(client: net.Socket, target: Target): Promise<Admission> {
    const id = ++this.seq;
    const cls = this.hooks.classify(target.host);
    const verdict = this.hooks.decide(target.host, cls.category);
    const proc = await this.attribute(client, id);
    this.hooks.emit(this.openEvent(id, target, "http", cls, verdict, proc));
    return { id, verdict };
  }

  /**
   * Closes a connection that has been answered before, without answering its newest request.
   * Only the first request on a connection can be put in ASCII or become a WebSocket, and a
   * client that sees a used connection close like this repeats the request on a new one.
   */
  private hangUp(client: net.Socket): void {
    if (this.leaving.has(client)) return; // More bad data on the way out is not news.
    this.leaving.add(client);
    const last = this.latest.get(client);
    // The answer before it goes out first, unless it can no longer be finished.
    if (last && last.req.complete && !last.writableFinished && !last.destroyed) last.once("finish", () => closeWhenWritten(client));
    else closeWhenWritten(client);
  }

  private startRelay(client: net.Socket, upstream: net.Socket, record: (relay: Relay, error: string | undefined) => void, hold?: RelayOptions["hold"]): void {
    const relay: Relay = new Relay(client, upstream, {
      ...(hold ? { hold } : {}),
      onClosed: (error) => {
        this.established.delete(finish);
        this.relays.delete(relay);
        record(relay, error);
      },
    });
    const finish = () => relay.finish();
    this.established.add(finish);
    this.relays.add(relay);
  }

  private async onConnect(req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
    const target = parseAuthority(req.url ?? "");
    if (!target || this.closing) {
      client.end(rawReply(target ? "503 Service Unavailable" : "400 Bad Request"));
      return;
    }
    const id = ++this.seq;
    const cls = this.hooks.classify(target.host);
    const verdict = this.hooks.decide(target.host, cls.category);

    if (verdict.action === "block") {
      const proc = await this.attribute(client, id);
      this.hooks.emit(this.openEvent(id, target, "tunnel", cls, verdict, proc));
      client.end(blockedReply(target, verdict));
      this.hooks.emit(this.closeEvent(id, 0, 0));
      return;
    }

    // Attribution runs beside the connect, so it costs no latency unless it is slower than the network.
    const [proc, dialed] = await Promise.all([
      this.attribute(client, id),
      this.openTunnel(target).then(
        (socket) => ({ socket, error: undefined }),
        (error: unknown) => ({ socket: undefined, error: this.closing ? SHUTDOWN : errorText(error) }),
      ),
    ]);
    // `dialed` is in the open event, so a log cut off before the close event still says whether the host was reached.
    this.hooks.emit(this.openEvent(id, target, "tunnel", cls, verdict, proc, dialed.socket !== undefined));

    const upstream = dialed.socket;
    if (!upstream) {
      client.end(rawReply("502 Bad Gateway", [UPSTREAM_FAILED]));
      this.hooks.emit(this.closeEvent(id, 0, 0, { error: dialed.error || "connect failed", failed: true }));
      return;
    }
    // One side went away in the meantime. The TCP connection was made, so this is not a failed attempt.
    if (upstream.destroyed || client.destroyed || this.closing) {
      const error = this.closing ? SHUTDOWN : upstream.destroyed ? "host closed the connection before the tunnel was set up" : "client went away";
      if (upstream.destroyed && !client.destroyed) client.end(rawReply("502 Bad Gateway", [UPSTREAM_FAILED]));
      else client.destroy();
      upstream.destroy();
      this.hooks.emit(this.closeEvent(id, 0, 0, { error }));
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    // Bytes that came with the request are the start of the tunnel's traffic.
    if (head.length) client.unshift(head);
    this.startRelay(client, upstream, (relay, error) => this.hooks.emit(this.closeEvent(id, relay.up, relay.down, { error })));
  }

  /** A plaintext WebSocket: the handshake goes out as the client wrote it, then the connection is relayed like a tunnel. */
  private async onWebSocket(client: net.Socket, received: Buffer): Promise<void> {
    const headEnd = received.indexOf("\r\n\r\n");
    const [requestLine = "", ...headers] = received.toString("latin1", 0, headEnd).split("\r\n");
    const requestTarget = requestLine.split(" ")[1] ?? "";
    const target = parseAuthority(/^http:\/\/([^/?#]*)/i.exec(requestTarget)?.[1] ?? "", 80);
    const path = rawPathOf(requestTarget);
    if (!target || !path || this.closing) {
      client.end(rawReply(this.closing ? "503 Service Unavailable" : "400 Bad Request"));
      return;
    }
    const { id, verdict } = await this.admit(client, target);
    if (verdict.action === "block") {
      client.end(blockedReply(target, verdict));
      this.hooks.emit(this.closeEvent(id, 0, 0));
      return;
    }
    let via: URL | undefined;
    let upstream: net.Socket;
    try {
      via = this.upstream.bypass?.(target.host, target.port) ? undefined : this.upstream.http;
      upstream = await this.open(via ? parentAddress(via) : target);
      if (this.closing) upstream.destroy();
      if (upstream.destroyed || client.destroyed) throw new Error(this.closing ? SHUTDOWN : "client went away");
    } catch (error) {
      client.end(rawReply("502 Bad Gateway", [UPSTREAM_FAILED]));
      this.hooks.emit(this.closeEvent(id, 0, 0, { error: this.closing ? SHUTDOWN : errorText(error), failed: true }));
      return;
    }
    const kept = headers.filter((line) => !/^proxy-(connection|authorization):/i.test(line));
    if (via && this.httpAuth) kept.push(`Proxy-Authorization: ${this.httpAuth}`);
    const head = Buffer.from([`GET ${via ? requestTarget : path} HTTP/1.1`, ...kept, "", ""].join("\r\n"), "latin1");
    upstream.write(head);
    const rest = received.subarray(headEnd + 4);
    if (rest.length) client.unshift(rest);
    // Nothing more from the client goes out until the server has agreed: after a refusal, what
    // the client sends next is a new request, perhaps for a host that is blocked.
    let status: number | undefined;
    const answered = answerStatus(upstream).then((code) => {
      status = code;
      if (code !== 101) client.on("data", () => client.destroySoon());
    });
    let silent = true;
    upstream.once("data", () => (silent = false));
    upstream.once("end", () => {
      if (silent && !client.destroyed) client.write(rawReply("502 Bad Gateway", [UPSTREAM_FAILED]));
    });
    this.startRelay(
      client,
      upstream,
      (relay, error) => {
        const reason = error ?? (silent ? (this.closing ? SHUTDOWN : "the connection ended without an answer") : undefined);
        this.hooks.emit(this.plainCloseEvent(id, { via, status, up: head.length + relay.up, down: relay.down, error: reason }));
      },
      { until: answered, accepts: () => status === 101 },
    );
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const client = req.socket;
    const reused = this.latest.has(client);
    if (reused && req.headers.upgrade?.toLowerCase() === "websocket" && /^http:/i.test(req.url ?? "")) {
      this.hangUp(client);
      return;
    }
    this.latest.set(client, res);
    this.sending.add(req);
    const sent = () => this.sending.delete(req);
    const outbound = await this.forward(req, res, client).catch(() => undefined);
    if (!outbound || outbound.destroyed || outbound.writableFinished) sent();
    else outbound.once("finish", sent).once("close", sent);
  }

  /** Answers a plaintext request, and returns the request that went out for it, if one did. */
  private async forward(req: http.IncomingMessage, res: http.ServerResponse, client: net.Socket): Promise<http.ClientRequest | undefined> {
    let url: URL | undefined;
    try {
      url = new URL(req.url ?? "");
    } catch {
      url = undefined;
    }
    if (!url) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("This is the earwig proxy. It only accepts proxied requests; see `earwig --help`.\n");
      return undefined;
    }
    const target = parseAuthority(url.host, DEFAULT_PORTS[url.protocol] ?? 80);
    if (!target || this.closing) {
      res.writeHead(target ? 503 : 400, { "content-type": "text/plain" });
      res.end(target ? "earwig: session ended\n" : "earwig: unsupported host name\n");
      return undefined;
    }
    const { id, verdict } = await this.admit(client, target);
    if (verdict.action === "block") {
      res.writeHead(403, { "content-type": "text/plain", "x-earwig": "blocked" });
      res.end(`earwig blocked ${target.host} (${verdict.rule ?? "policy"})\n`);
      this.hooks.emit(this.closeEvent(id, 0, 0));
      return undefined;
    }
    if (url.protocol !== "http:") {
      // `GET ftp://…` asks a proxy to speak FTP. An HTTP answer would be saved as if it were the file (curl does), so there is none.
      client.destroy();
      this.hooks.emit(this.closeEvent(id, 0, 0, { error: `${url.protocol}// requests are not supported through a proxy like earwig`, failed: true }));
      return undefined;
    }
    // From here on, every way out of this function writes exactly one close event.
    const refuse = (message: string) => {
      if (!res.headersSent) res.writeHead(502, { "x-earwig": "upstream-failed" });
      res.end();
      this.hooks.emit(this.closeEvent(id, 0, 0, { error: message, failed: true }));
    };
    const goneAway = () => this.closing || res.destroyed || client.destroyed;
    let via: URL | undefined;
    let wire: net.Socket;
    try {
      // If the client or the session went away in the meantime, the request must not be forwarded at all.
      if (goneAway()) throw new Error("client went away");
      via = this.upstream.bypass?.(target.host, target.port) ? undefined : this.upstream.http;
      wire = await this.open(via ? parentAddress(via) : target);
      if (goneAway()) {
        wire.destroy();
        throw new Error("client went away");
      }
    } catch (error) {
      if (goneAway()) res.destroy();
      refuse(this.closing ? SHUTDOWN : errorText(error));
      return undefined;
    }

    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    for (const name of HOP_BY_HOP) delete headers[name];
    // The answer to TRACE repeats the request, password included, to whoever asked.
    if (via && this.httpAuth && req.method !== "TRACE") headers["proxy-authorization"] = this.httpAuth;
    const uploads = req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0;
    // The path goes out as the client wrote it. The URL parser tidies it: `/a/%2e%2e/b` becomes `/b`.
    const path = rawPathOf(req.url ?? "") ?? url.pathname + url.search;

    let status: number | undefined;
    let unforwardable = false;
    let finished = false;
    let answered = false;
    const finish = (error?: string) => {
      if (finished) return;
      finished = true;
      this.established.delete(onShutdown);
      client.off("end", passEndOn);
      client.off("close", drop);
      // Read off the outbound socket, which serves this request alone: what really went over the wire,
      // after earwig's own header changes. `bytesWritten` includes what is still waiting in memory.
      this.hooks.emit(this.plainCloseEvent(id, { via, status, up: wire.bytesWritten - wire.writableLength, down: wire.bytesRead, error, unforwardable }));
      req.resume(); // The rest of an unwanted upload is read and dropped.
    };
    // A client that ends its side either waits for the answer or has gone, and the two look the same
    // from here. The server hears of it as it would without a proxy, and decides whether to go on.
    const passEndOn = () => {
      const end = () => wire.end();
      if (outbound.writableFinished) end();
      else outbound.once("finish", end);
    };
    const onShutdown = () => {
      finish();
      wire.destroy();
    };
    /** The client is gone. An upload that is here in full still goes on to a server that has answered it. */
    const drop = () => {
      if (answered && req.complete && (req.readableEnded || !req.destroyed)) {
        wire.setTimeout(STALLED_MS, onShutdown);
        return;
      }
      finish();
      outbound.destroy();
      wire.destroy(); // Node leaves it open when both the request and the answer are complete.
    };
    /** The client has its whole answer. What it is still sending goes on to the server until one of them closes. */
    const answerDone = () => {
      answered = true;
      const done = () => {
        wire.destroySoon();
        finish();
      };
      if (outbound.writableFinished || wire.destroyed) done();
      else outbound.once("finish", done).once("close", done);
    };
    /** Cuts the client off, so that it does not take a partial body for a whole one. */
    const cut = () => client.resetAndDestroy();

    const onResponse = (upstreamRes: http.IncomingMessage) => {
      status = upstreamRes.statusCode;
      if (uploads) outbound.shouldKeepAlive = true; // See below: the server's answer has just set it back.
      upstreamRes.once("error", (e) => {
        if (res.writableEnded) return; // The client has its whole answer.
        finish(e.message);
        cut();
      });
      // As the server wrote them: names keep their case, and repeated headers stay separate.
      const responseHeaders: string[] = [];
      for (let i = 0; i + 1 < upstreamRes.rawHeaders.length; i += 2) {
        const name = upstreamRes.rawHeaders[i] as string;
        if (!RESPONSE_HOP_BY_HOP.includes(name.toLowerCase())) responseHeaders.push(name, upstreamRes.rawHeaders[i + 1] as string);
      }
      try {
        // Node parses replies that it then refuses to send on, such as status 099 or a Trailer header
        // without chunking. They become a 502, or a server could take the proxy down with one.
        res.writeHead(status ?? 502, upstreamRes.statusMessage, responseHeaders);
      } catch {
        unforwardable = true;
        upstreamRes.destroy();
        if (!res.headersSent) res.writeHead(502, { "x-earwig": "upstream-failed" });
        res.end();
        finish("the response could not be forwarded");
        return;
      }
      // These end with their headers. Some servers send a body all the same, and Node's error about it must not cost the client its answer.
      if (req.method === "HEAD" || status === 204 || status === 304) {
        res.end();
        answerDone();
        return;
      }
      // Sends the headers now, because an event stream may be slow to send its first event.
      // flushHeaders() would write them as UTF-8 and so change any byte above 0x7f.
      res.write("", "latin1");
      upstreamRes.once("end", answerDone);
      upstreamRes.pipe(res);
    };
    let outbound: http.ClientRequest;
    try {
      outbound = http.request({ createConnection: () => wire, host: target.host, port: target.port, method: req.method, path: via ? `http://${url.host}${path}` : path, headers, maxHeaderSize: MAX_HEAD }, onResponse);
    } catch (error) {
      wire.destroy();
      refuse(`could not forward the request: ${errorText(error)}`);
      return undefined;
    }
    // A server may answer first and read the rest of an upload later. Node hangs up once the answer
    // is complete, if either side has said that the connection closes then. Without a proxy the upload would go on.
    if (uploads) {
      if (res.shouldKeepAlive) outbound.shouldKeepAlive = true;
      const done = () => closeWhenWritten(client);
      client.destroySoon = () => void (outbound.writableFinished || wire.destroyed ? done() : outbound.once("finish", done).once("close", done));
    }
    this.established.add(onShutdown);
    outbound.once("error", (e) => {
      // A stopped program ends its side. A server that then hangs up has done nothing wrong, unless it had begun to answer.
      const gone = answered || client.destroyed || (client.readableEnded && status === undefined);
      if (!finished && !answered) {
        if (res.headersSent) cut();
        else {
          res.writeHead(502, { "x-earwig": "upstream-failed" });
          res.end();
        }
      }
      finish(gone ? undefined : e.message);
    });
    outbound.on("error", () => {});
    client.once("close", drop);
    // Also emitted when the answer is complete, which an upload may outlast.
    res.once("close", () => (answered ? undefined : drop()));
    pour(req, outbound, { usable: () => !finished && !outbound.destroyed });
    if (client.readableEnded) passEndOn();
    else client.once("end", passEndOn);
    return outbound;
  }
}

/** The status an HTTP server answers with, on a socket that someone else reads as well. Undefined when it closes without one. */
function answerStatus(socket: net.Socket): Promise<number | undefined> {
  return new Promise((resolve) => {
    let start = "";
    const settle = () => {
      socket.off("data", onData);
      socket.off("close", settle);
      resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(start)?.[1]) || undefined);
    };
    const onData = (chunk: Buffer) => {
      start += chunk.toString("latin1", 0, 16);
      if (start.length >= "HTTP/1.1 101".length) settle();
    };
    socket.on("data", onData);
    socket.once("close", settle);
  });
}

const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443, "ftp:": 21, "ws:": 80, "wss:": 443 };

function blockedReply(target: Target, verdict: Verdict): string {
  return rawReply("403 Forbidden", ["X-Earwig: blocked"], `earwig blocked ${target.host} (${verdict.rule ?? "policy"})\n`);
}
