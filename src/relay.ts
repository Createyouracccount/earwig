import type net from "node:net";
import type { Readable } from "node:stream";

/** How long a connection may linger once one side is gone and everything for the other has been handed over. */
const LINGER_MS = 1000;

/** The part of a socket or an outgoing HTTP request that `pour` needs. */
interface Sink {
  write(chunk: Buffer, done: (error?: Error | null) => void): boolean;
  end(): unknown;
}

/**
 * Copies everything `from` receives to `to`, and ends `to` after it. With `until`,
 * nothing is written before that promise has resolved.
 *
 * Each write waits for one turn of the event loop, so that an answer that is already
 * there is read first. A server may refuse an upload half-way and close, and a write to
 * the closed connection would tear the socket down with the answer still unread in it.
 */
export function pour(from: Readable, to: Sink, options: { usable: () => boolean; written?: (bytes: number) => void; until?: Promise<void> | undefined }): void {
  // The source can report its end while its last chunk is still waiting here.
  let waiting = false;
  let ended = false;
  let full = false;
  const next = () => {
    full = false;
    if (ended) to.end();
    else from.resume();
  };
  from.on("data", (chunk: Buffer) => {
    from.pause();
    waiting = true;
    const hand = () => {
      waiting = false;
      // With nobody left to take it, the rest is read and dropped, so that the sender gets to see its answer.
      // Waits on the write itself, because an HTTP request has no "drain" event once its answer is there.
      const more =
        !options.usable() ||
        to.write(chunk, (error) => {
          if (!error) options.written?.(chunk.length);
          if (full) next();
        });
      if (more || ended) next();
      else full = true;
    };
    if (options.until) void options.until.then(() => setImmediate(hand));
    else setImmediate(hand);
  });
  const onEnd = () => {
    ended = true;
    if (!waiting) to.end();
  };
  if (from.readableEnded) onEnd();
  else from.once("end", onEnd);
}

export interface RelayOptions {
  /** Called once, when both sides are closed. */
  onClosed: (error: string | undefined) => void;
  /** Holds what the client sends back until the promise resolves, and then drops it unless `accepts` says that it may go on. */
  hold?: { until: Promise<void>; accepts: () => boolean };
}

/**
 * Joins a client to the server it asked for, the way a wire would.
 *
 * - Each direction ends by itself, and what was in transit when the other side closed
 *   is delivered however slowly it is read.
 * - A cut connection is passed on as a reset, never as a normal end, so that a partial
 *   download is not taken for a whole one.
 * - Bytes are counted when they have been handed on, not when they arrive.
 */
export class Relay {
  up = 0;
  down = 0;
  private error: string | undefined;
  private done = false;
  private readonly closed = new Set<net.Socket>();

  constructor(
    private readonly client: net.Socket,
    private readonly upstream: net.Socket,
    private readonly options: RelayOptions,
  ) {
    upstream.on("error", (error) => (this.error ??= error.message));
    client.on("error", () => {}); // A client that vanishes is routine; "close" does the bookkeeping.
    pour(client, upstream, {
      usable: () => !upstream.destroyed && !upstream.writableEnded && (options.hold?.accepts() ?? true),
      written: (bytes) => (this.up += bytes),
      until: options.hold?.until,
    });
    upstream.on("data", (chunk: Buffer) => {
      if (client.destroyed || client.writableEnded) return;
      const more = client.write(chunk, (error) => {
        if (!error) this.down += chunk.length;
      });
      if (more) return;
      upstream.pause();
      client.once("drain", () => upstream.resume());
    });
    if (upstream.readableEnded) client.end();
    else upstream.once("end", () => client.end());
    client.once("close", () => this.sideClosed(client, upstream));
    upstream.once("close", () => this.sideClosed(upstream, client));
    client.resume();
    upstream.resume();
  }

  /** True while the client may still ask or read, or bytes are on their way to the server. */
  get busy(): boolean {
    return !this.done && ((!this.client.destroyed && !this.client.readableEnded) || (!this.upstream.destroyed && !this.upstream.writableFinished));
  }

  finish(): void {
    this.client.destroy();
    this.upstream.destroy();
    this.settle();
  }

  private sideClosed(gone: net.Socket, other: net.Socket): void {
    this.closed.add(gone);
    if (this.closed.size === 2) {
      this.settle();
      return;
    }
    if (other.destroyed) return; // Its own "close" is on the way.
    if (!gone.readableEnded) {
      // It never said that it was finished, so the other side must not hear that it was.
      other.resetAndDestroy();
      return;
    }
    // Whoever copies its data ends the other side. Ending it from here would drop a chunk that is still waiting.
    other.resume();
    const closeSoon = () => {
      const timer = setTimeout(() => other.destroy(), LINGER_MS);
      other.once("close", () => clearTimeout(timer));
    };
    if (other.writableFinished) closeSoon();
    else other.once("finish", closeSoon);
  }

  private settle(): void {
    if (this.done) return;
    this.done = true;
    this.options.onClosed(this.error);
  }
}
