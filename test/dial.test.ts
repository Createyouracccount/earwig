// Connecting to a host with several addresses, with sockets whose fate the test decides.
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { type Network, dialTcp } from "../src/dial.js";

/** A network with these addresses, on which nothing connects until the test says so. */
function network(...addresses: string[]): { tried: Map<string, net.Socket>; system: Network } {
  const tried = new Map<string, net.Socket>();
  return {
    tried,
    system: {
      lookup: (_host, done) => done(null, addresses.map((address) => ({ address, family: net.isIP(address) }))),
      connect: (address) => {
        const socket = new net.Socket();
        tried.set(address, socket);
        return socket;
      },
    },
  };
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("an address that never answers is given up after the time limit", async () => {
  const { tried, system } = network("192.0.2.1");
  await assert.rejects(dialTcp("slow.test", 443, 60, system).socket, /connect timeout/);
  assert.equal(tried.get("192.0.2.1")?.destroyed, true);
});

test("the next address is tried alongside a slow one, the families take turns, and the losers are closed", async () => {
  const { tried, system } = network("2001:db8::1", "2001:db8::2", "192.0.2.1");
  const { socket } = dialTcp("many.test", 443, 5000, system);
  assert.deepEqual([...tried.keys()], ["2001:db8::1"]);
  await pause(330);
  assert.deepEqual([...tried.keys()], ["2001:db8::1", "192.0.2.1"]);
  tried.get("192.0.2.1")?.emit("connect");
  assert.equal(await socket, tried.get("192.0.2.1"));
  assert.deepEqual([...tried.values()].map((s) => s.destroyed), [true, false]);
  (await socket).destroy();
  await pause(300);
  assert.equal(tried.size, 2, "nothing is tried after the race is won");
});
