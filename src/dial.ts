import { ADDRCONFIG, lookup } from "node:dns";
import net, { isIP } from "node:net";

/** How long one address may take before the next one is tried alongside it (RFC 8305 recommends 250 ms). */
const NEXT_ADDRESS_MS = 250;

export interface Dialing {
  /** Resolves to a connected socket. It keeps an error listener, so a later reset is never an unhandled error. */
  socket: Promise<net.Socket>;
  abort(reason: Error): void;
}

/** What dialing needs from the system. A test puts its own in place. */
export interface Network {
  lookup(host: string, done: (error: Error | null, addresses: { address: string; family: number }[]) => void): void;
  connect(address: string, port: number): net.Socket;
}

const SYSTEM: Network = {
  // The hint Node's own net.connect uses: no IPv6 addresses on a machine without IPv6.
  lookup: (host, done) => lookup(host, { all: true, hints: process.platform === "win32" ? 0 : ADDRCONFIG }, done),
  connect: (host, port) => net.connect({ host, port, allowHalfOpen: true, noDelay: true }),
};

/** The resolver's order, but alternating between IPv6 and IPv4, so that one dead family costs little. */
function alternateFamilies(addresses: readonly { address: string; family: number }[]): string[] {
  const first = addresses.filter((a) => a.family === addresses[0]?.family).map((a) => a.address);
  const second = addresses.filter((a) => a.family !== addresses[0]?.family).map((a) => a.address);
  const mixed: string[] = [];
  for (let i = 0; i < Math.max(first.length, second.length); i++) mixed.push(...first.slice(i, i + 1), ...second.slice(i, i + 1));
  return mixed;
}

/**
 * Opens a TCP connection to a host that may have several addresses. The first to connect
 * wins. Attempts overlap: Node's own `autoSelectFamily` gives a slow address up after
 * 250 ms, which makes a distant server unreachable.
 *
 * The socket is half-open capable. relay.ts decides when a connection is over.
 */
export function dialTcp(host: string, port: number, timeoutMs: number, system: Network = SYSTEM): Dialing {
  let abort: (reason: Error) => void = () => {};
  const socket = new Promise<net.Socket>((resolve, reject) => {
    const attempts = new Set<net.Socket>();
    let queue: string[] = [];
    let settled = false;
    let lastError: Error | undefined;
    let nextTimer: NodeJS.Timeout | undefined;

    const settle = (outcome: Error | net.Socket) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(nextTimer);
      for (const attempt of attempts) if (attempt !== outcome) attempt.destroy();
      if (outcome instanceof net.Socket) resolve(outcome);
      else reject(outcome);
    };
    const limit = setTimeout(() => settle(new Error("connect timeout")), timeoutMs);
    abort = settle;

    const tryNext = () => {
      clearTimeout(nextTimer);
      const address = queue.shift();
      if (settled) return;
      if (address === undefined) {
        if (attempts.size === 0) settle(lastError ?? new Error("connect failed"));
        return;
      }
      const attempt = system.connect(address, port);
      attempts.add(attempt);
      attempt.on("error", (error) => (lastError = error));
      attempt.once("connect", () => settle(attempt));
      attempt.once("close", () => {
        attempts.delete(attempt);
        tryNext();
      });
      if (queue.length > 0) nextTimer = setTimeout(tryNext, NEXT_ADDRESS_MS);
    };

    if (isIP(host)) {
      queue = [host];
      tryNext();
      return;
    }
    system.lookup(host, (error, addresses) => {
      if (error) settle(error);
      else {
        queue = alternateFamilies(addresses);
        tryNext();
      }
    });
  });
  return { socket, abort: (reason) => abort(reason) };
}

/** Asks a parent proxy for a tunnel. Bytes that came along with its answer are put back on the socket. */
export function requestTunnel(socket: net.Socket, authority: string, auth: string | undefined, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    let interim = 0;
    const settle = (error?: Error) => {
      clearTimeout(limit);
      // Paused first: a flowing socket without a listener drops what the server sends before the tunnel is piped.
      socket.pause();
      socket.off("data", onData);
      socket.off("error", settle);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      if (error) {
        socket.destroy();
        reject(error);
      } else resolve();
    };
    const limit = setTimeout(() => settle(new Error("connect timeout")), timeoutMs);
    const onEnd = () => settle(new Error("connection closed before it was established"));
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffered.length > 16_384) settle(new Error("upstream proxy sent an oversized reply"));
          return;
        }
        // Exactly three digits: `2010` is not a status code.
        const status = /^HTTP\/1\.[01] (\d{3})(?=[ \r]|$)/.exec(buffered.toString("latin1", 0, end))?.[1];
        const rest = buffered.subarray(end + 4);
        // A 1xx reply is not the answer yet.
        if (status?.startsWith("1") && status !== "101" && ++interim <= 8) {
          buffered = rest;
          continue;
        }
        // Any 2xx answer to CONNECT opens the tunnel (RFC 9110, 9.3.6).
        if (!status?.startsWith("2")) {
          settle(new Error(`upstream proxy refused the tunnel (${status ?? "no status"})`));
          return;
        }
        settle();
        if (rest.length) socket.unshift(rest);
        return;
      }
    };
    socket.on("data", onData);
    socket.once("error", settle);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`);
  });
}
