import assert from "node:assert/strict";
import type net from "node:net";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Relay } from "../src/relay.js";

/** One side of a relay whose events come in exactly the order a test needs. */
class Side extends Duplex {
  got = Buffer.alloc(0);
  finishedCleanly = false;
  /** Writing fails, as it does once the other end has closed. */
  broken = false;
  constructor(private readonly writeMs = 0) {
    super({ allowHalfOpen: true });
  }
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void): void {
    if (this.broken) {
      done(new Error("write EPIPE"));
      return;
    }
    setTimeout(() => {
      this.got = Buffer.concat([this.got, chunk]);
      done();
    }, this.writeMs);
  }
  override _final(done: () => void): void {
    this.finishedCleanly = true;
    done();
  }
  resetAndDestroy(): this {
    return this.destroy();
  }
  /** The last data and the end of the stream, read from the system in one go, as Linux does. */
  endWith(text: string): void {
    this.push(text);
    this.push(null);
    this.read(0);
  }
}

function join(client: Side, upstream: Side): { relay: Relay; closed: Promise<void> } {
  let relay!: Relay;
  const closed = new Promise<void>((resolve) => {
    relay = new Relay(client as unknown as net.Socket, upstream as unknown as net.Socket, { onClosed: () => resolve() });
  });
  return { relay, closed };
}

test("the last chunk is delivered when the client's end arrives together with it", async () => {
  for (const writeMs of [0, 30]) {
    const client = new Side();
    const upstream = new Side(writeMs);
    const { relay, closed } = join(client, upstream);
    upstream.push("done");
    upstream.push(null); // The server has finished sending; the client has not.
    await new Promise((resolve) => client.once("finish", resolve));
    client.push("first,");
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.endWith("last");
    await new Promise((resolve) => client.once("close", resolve));
    assert.equal(relay.busy, true, "the client is gone, but its last bytes are still on their way");
    await closed;
    assert.equal(upstream.got.toString(), "first,last");
    assert.equal(upstream.finishedCleanly, true);
    assert.deepEqual([relay.up, relay.down], [10, 4]);
    assert.equal(relay.busy, false);
  }
});

test("an answer that is already there is read before a write that would fail", async () => {
  const client = new Side();
  const upstream = new Side();
  upstream.broken = true; // The server refused the upload and closed.
  const { relay, closed } = join(client, upstream);
  client.once("data", () =>
    process.nextTick(() => {
      upstream.push("413 too big");
      upstream.push(null);
    }),
  );
  client.push("more of the upload");
  await closed;
  assert.equal(client.got.toString(), "413 too big");
  assert.equal(client.finishedCleanly, true);
  assert.deepEqual([relay.up, relay.down], [0, 11], "what the server refused was not sent");
});

test("bytes that never reached the client are not counted as received", async () => {
  const client = new Side();
  const upstream = new Side();
  client.broken = true;
  const { relay, closed } = join(client, upstream);
  upstream.push("answer");
  await closed;
  assert.equal(relay.down, 0);
});

test("a slow reader slows the sender down, instead of having earwig hold everything in memory", async () => {
  const size = 200 * 65_536;
  for (const direction of ["upload", "download"]) {
    const from = new Side();
    const to = new Side(1);
    const { closed } = direction === "upload" ? join(from, to) : join(to, from);
    let held = 0;
    const timer = setInterval(() => (held = Math.max(held, to.writableLength)), 1);
    for (let i = 0; i < 200; i++) from.push(Buffer.alloc(65_536));
    from.push(null);
    to.push(null);
    await closed;
    clearInterval(timer);
    assert.equal(to.got.length, size, direction);
    assert.ok(held > 0 && held < size / 10, `${direction}: up to ${held} bytes were waiting in earwig`);
  }
});

test("a client that is still sending gets a moment to read the answer after the server has gone", async () => {
  const client = new Side();
  const upstream = new Side();
  const { closed } = join(client, upstream);
  upstream.push("answer");
  upstream.push(null);
  await new Promise((resolve) => client.once("finish", resolve));
  upstream.destroy();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(client.destroyed, false);
  client.endWith("");
  await closed;
});

// The order in which data, ends and the join itself come depends on the
// system and on Node's version: Linux with Node 20 and 22 reads the last data
// and the end in one go, macOS does not. So this tries many orders instead of
// waiting for a machine that has the bad one. A failure names its seed.
test("in whatever order data and ends arrive, everything is delivered and both sides are ended", async () => {
  const pause = (ms: number) => new Promise<void>((resolve) => (ms === 0 ? setImmediate(resolve) : setTimeout(resolve, ms)));
  const play = async (seed: number): Promise<string | undefined> => {
    let state = seed * 7919 + 1;
    const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
    for (let i = 0; i < 5; i++) random();
    const pick = <T>(...from: T[]) => from[Math.floor(random() * from.length)] as T;
    const plan = () => ({ side: new Side(pick(0, 2, 20)), chunks: Array.from({ length: Math.floor(random() * 5) }, () => ({ after: pick(0, 0, 1, 5), size: pick(1, 100, 20_000, 70_000) })), together: random() < 0.5 });
    const client = plan();
    const upstream = plan();
    const send = async ({ side, chunks, together }: typeof client) => {
      for (const [i, { after, size }] of chunks.entries()) {
        await pause(after);
        side.push(Buffer.alloc(size));
        if (i < chunks.length - 1 || !together) await pause(0);
      }
      side.push(null);
      side.read(0);
    };
    void send(client);
    void send(upstream);
    await pause(pick(0, 0, 3, 12)); // A side may be finished before there is a relay.
    const { relay, closed } = join(client.side, upstream.side);
    const late = new Promise<string>((resolve) => setTimeout(resolve, 5000, "the relay never ended").unref());
    const problem = await Promise.race([closed, late]);
    const total = (chunks: { size: number }[]) => chunks.reduce((sum, { size }) => sum + size, 0);
    const wanted = [total(client.chunks), total(upstream.chunks)];
    const facts = { delivered: [upstream.side.got.length, client.side.got.length], counted: [relay.up, relay.down] };
    if (problem || !client.side.finishedCleanly || !upstream.side.finishedCleanly) return `seed ${seed}: ${problem ?? "one side was not ended"}`;
    return isDeepStrictEqual(facts, { delivered: wanted, counted: wanted }) ? undefined : `seed ${seed}: sent ${wanted}, ${JSON.stringify(facts)}`;
  };
  const problems = await Promise.all(Array.from({ length: 150 }, (_, seed) => play(seed)));
  assert.deepEqual(problems.filter((problem) => problem !== undefined).slice(0, 5), []);
});
