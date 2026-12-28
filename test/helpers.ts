import http from "node:http";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { programName } from "../src/attribution.js";
import { Catalog } from "../src/catalog.js";
import { Policy, type PolicyOptions } from "../src/policy.js";
import { EgressProxy, type ProxyOptions } from "../src/proxy.js";
import type { CatalogEntry, CloseEvent, OpenEvent, ProcEvent, ProcRef } from "../src/types.js";

/** What a report calls the Node.js that runs the tests: `node`, or `node-24` on Fedora. */
export const NODE = programName(process.execPath);

/** A test of something that only macOS does. It does not exist elsewhere, because a skipped test fails `npm run verify`. */
export function macOnly(name: string, run: () => Promise<void>): void {
  if (process.platform === "darwin") test(name, run);
}

/** The same for Linux. */
export function linuxOnly(name: string, run: () => Promise<void>): void {
  if (process.platform === "linux") test(name, run);
}

/** The same for Windows. */
export function windowsOnly(name: string, run: () => Promise<void>): void {
  if (process.platform === "win32") test(name, run);
}

/** For what Windows does not have, such as signals and shell scripts. */
export function unixOnly(name: string, run: () => Promise<void> | void): void {
  if (process.platform !== "win32") test(name, run);
}

export function tempDir(prefix = "earwig-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A TCP server that echoes every byte back. Stands in for a TLS endpoint behind a tunnel. */
export async function startEchoServer(): Promise<{ port: number; accepted: () => number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    accepted: () => accepted,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A plain HTTP origin that answers every request with a fixed body. */
export async function startHttpOrigin(body = "hello from origin", beforeAnswer?: () => Promise<void>): Promise<{ port: number; requests: http.IncomingMessage[]; close: () => Promise<void> }> {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    req.resume();
    req.on("end", async () => {
      await beforeAnswer?.();
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Harness {
  proxy: EgressProxy;
  port: number;
  events: Array<OpenEvent | CloseEvent | ProcEvent>;
  opens: () => OpenEvent[];
  closes: () => CloseEvent[];
  /** Resolves once `count` close events have been recorded. */
  waitForCloses: (count: number) => Promise<void>;
  close: () => Promise<void>;
}

export async function startProxy(
  options: { catalog?: CatalogEntry[]; policy?: PolicyOptions; attribute?: (port: number) => Promise<ProcRef | undefined> } & Partial<ProxyOptions> = {},
): Promise<Harness> {
  const catalog = new Catalog(options.catalog ?? []);
  const policy = new Policy(options.policy);
  const events: Array<OpenEvent | CloseEvent | ProcEvent> = [];
  const started = Date.now();
  const proxy = new EgressProxy({
    upstream: options.upstream,
    connectTimeoutMs: options.connectTimeoutMs ?? 3000,
    attributionTimeoutMs: options.attributionTimeoutMs,
    hooks: {
      classify: (host) => catalog.classify(host),
      decide: (host, category) => policy.decide(host, category),
      attribute: options.attribute,
      emit: (event) => events.push(event),
      now: () => Date.now() - started,
    },
  });
  const port = await proxy.listen();
  const closes = () => events.filter((e): e is CloseEvent => e.type === "close");
  return {
    proxy,
    port,
    events,
    opens: () => events.filter((e): e is OpenEvent => e.type === "open"),
    closes,
    waitForCloses: async (count) => {
      const deadline = Date.now() + 3000;
      while (closes().length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} close events; saw ${closes().length}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    },
    close: () => proxy.close(),
  };
}

/** Opens a CONNECT tunnel through a proxy and returns the raw reply head and the socket. */
export function connectThrough(proxyPort: number, authority: string): Promise<{ status: number; head: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1");
    let buffered = Buffer.alloc(0);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("proxy closed the connection without replying")));
    socket.on("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) return;
      // Paused while it changes hands: a flowing socket with no listener drops
      // data, and bytes can arrive in the same packet as the reply head.
      socket.pause();
      socket.off("data", onData);
      const head = buffered.toString("latin1", 0, end);
      const rest = buffered.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), head, socket });
      // The caller attaches its listeners right after the await; then the socket flows again.
      setImmediate(() => socket.resume());
    };
    socket.on("data", onData);
  });
}

/** Sends a plaintext HTTP request through a proxy, the way a proxy-aware client would. */
export function httpThrough(proxyPort: number, url: string, options: { method?: string; body?: string } = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    // A connection of its own: Node 20 can forget to listen for errors on one that it uses again.
    const req = http.request({ agent: false, host: "127.0.0.1", port: proxyPort, method: options.method ?? "GET", path: url, headers: { host: new URL(url).host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.once("error", reject);
    req.end(options.body);
  });
}

/** A loopback port that nothing listens on, so a connection to it is refused at once. */
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
