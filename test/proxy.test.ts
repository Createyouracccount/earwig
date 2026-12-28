import assert from "node:assert/strict";
import { test } from "node:test";
import net from "node:net";
import { summarize } from "../src/summary.js";
import { parseAuthority, proxyAuth, rawPathOf } from "../src/proxy.js";
import { closedPort, connectThrough, httpThrough, startEchoServer, startHttpOrigin, startProxy } from "./helpers.js";

test("parseAuthority accepts host:port, bracketed IPv6 and bare hosts", () => {
  assert.deepEqual(parseAuthority("API.Example.com:443"), { host: "api.example.com", port: 443 });
  assert.deepEqual(parseAuthority("example.com"), { host: "example.com", port: 443 });
  assert.deepEqual(parseAuthority("[::1]:8443"), { host: "::1", port: 8443 });
  assert.deepEqual(parseAuthority("127.0.0.1:80"), { host: "127.0.0.1", port: 80 });
  assert.deepEqual(parseAuthority("Tracker.Example.com.:443"), { host: "tracker.example.com", port: 443 }, "a trailing dot must not dodge a rule");
  assert.deepEqual(parseAuthority("example.org..:443"), { host: "example.org", port: 443 });
  assert.equal(parseAuthority(".:443"), undefined);
  // Every spelling of an address comes out the same way.
  assert.deepEqual(parseAuthority("[0:0:0:0:0:0:0:1]:443"), { host: "::1", port: 443 });
  assert.deepEqual(parseAuthority("[::ffff:127.0.0.1]:443"), { host: "127.0.0.1", port: 443 });
  assert.deepEqual(parseAuthority("127.1:443"), { host: "127.0.0.1", port: 443 });
  assert.deepEqual(parseAuthority("2130706433:443"), { host: "127.0.0.1", port: 443 });
  assert.deepEqual(parseAuthority("0x7f.0.0.1:443"), { host: "127.0.0.1", port: 443 });
});

test("parseAuthority rejects anything that is not a plain host name", () => {
  for (const bad of ["", "host:0", "host:70000", "host:abc", "user@host:443", "a b:443", "host/path:443", "::1:443", "[::1", "\x1b[31mred.test:443", "<img>.test:443", "host\r\nX: y:443", "[example.com]:443", "ex%61mple.com:443", "a..b:443", "host:1e3", "[fe80::1%eth0]:443"]) {
    assert.equal(parseAuthority(bad), undefined, JSON.stringify(bad));
  }
});

test("a CONNECT tunnel relays bytes both ways and counts them", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy({ catalog: [{ pattern: "127.0.0.1", owner: "Test", category: "model-api" }] });
  try {
    const { status, socket } = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
    assert.equal(status, 200);
    const payload = Buffer.alloc(5000, "x");
    const received = await new Promise<Buffer>((resolve) => {
      let got = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        got = Buffer.concat([got, chunk]);
        if (got.length >= payload.length) resolve(got);
      });
      socket.write(payload);
    });
    assert.equal(received.length, 5000);
    socket.destroy();
    await harness.waitForCloses(1);

    const [open] = harness.opens();
    assert.equal(open?.host, "127.0.0.1");
    assert.equal(open?.port, echo.port);
    assert.equal(open?.scheme, "tunnel");
    assert.equal(open?.action, "allow");
    assert.equal(open?.category, "model-api");
    assert.equal(open?.owner, "Test");
    const [close] = harness.closes();
    assert.equal(close?.up, 5000);
    assert.equal(close?.down, 5000);
  } finally {
    await harness.close();
    await echo.close();
  }
});

test("a blocked host gets 403 and no outbound connection is made", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy({ policy: { block: ["127.0.0.1"] } });
  try {
    const { status, head, socket } = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
    assert.equal(status, 403);
    assert.match(head, /X-Earwig: blocked/);
    socket.destroy();
    await harness.waitForCloses(1);
    assert.equal(harness.opens()[0]?.action, "block");
    assert.equal(harness.opens()[0]?.rule, "127.0.0.1");
    assert.deepEqual([harness.closes()[0]?.up, harness.closes()[0]?.down], [0, 0]);
  } finally {
    await harness.close();
    await echo.close();
  }
});

test("an unreachable target yields 502 and records the error", async () => {
  const echo = await startEchoServer();
  const deadPort = echo.port;
  await echo.close(); // Nothing listens here any more.
  const harness = await startProxy();
  try {
    const { status, socket } = await connectThrough(harness.port, `127.0.0.1:${deadPort}`);
    assert.equal(status, 502);
    socket.destroy();
    await harness.waitForCloses(1);
    assert.ok(harness.closes()[0]?.error, "the close event should carry the connect error");
  } finally {
    await harness.close();
  }
});

test("a malformed CONNECT target is refused with 400 and is not recorded", async () => {
  const harness = await startProxy();
  try {
    const { status, socket } = await connectThrough(harness.port, "user@internal.test:443");
    assert.equal(status, 400);
    socket.destroy();
    assert.equal(harness.events.length, 0);
  } finally {
    await harness.close();
  }
});

test("plaintext HTTP is forwarded, counted and marked as http", async () => {
  const origin = await startHttpOrigin("hello from origin");
  const harness = await startProxy();
  try {
    const response = await httpThrough(harness.port, `http://127.0.0.1:${origin.port}/path?q=1`, { method: "POST", body: "12345" });
    assert.equal(response.status, 200);
    assert.equal(response.body, "hello from origin");
    await harness.waitForCloses(1);
    assert.equal(origin.requests[0]?.url, "/path?q=1");
    assert.equal(origin.requests[0]?.method, "POST");
    assert.equal(origin.requests[0]?.headers["proxy-connection"], undefined);
    assert.equal(harness.opens()[0]?.scheme, "http");
    // Head plus body: the body is 5 bytes up and 17 bytes down, and each head is a few dozen more.
    const close = harness.closes()[0];
    assert.ok(close && close.up > 5 + 30 && close.up < 5 + 400, `up=${close?.up}`);
    assert.ok(close && close.down > 17 + 30 && close.down < 17 + 400, `down=${close?.down}`);
  } finally {
    await harness.close();
    await origin.close();
  }
});

test("blocked plaintext HTTP gets 403 and never reaches the origin", async () => {
  const origin = await startHttpOrigin();
  const harness = await startProxy({ policy: { frozen: true, lockedHosts: ["other.test"] } });
  try {
    const response = await httpThrough(harness.port, `http://127.0.0.1:${origin.port}/`);
    assert.equal(response.status, 403);
    assert.equal(response.headers["x-earwig"], "blocked");
    assert.equal(origin.requests.length, 0);
  } finally {
    await harness.close();
    await origin.close();
  }
});

test("a request that is not a proxy request gets a helpful 400", async () => {
  const harness = await startProxy();
  try {
    const response = await fetch(`http://127.0.0.1:${harness.port}/`);
    assert.equal(response.status, 400);
    assert.match(await response.text(), /earwig proxy/);
  } finally {
    await harness.close();
  }
});

test("tunnels chain through a parent proxy when one is configured", async () => {
  const echo = await startEchoServer();
  const parent = await startProxy();
  const child = await startProxy({ upstream: { tunnel: new URL(`http://127.0.0.1:${parent.port}`) } });
  try {
    const { status, socket } = await connectThrough(child.port, `127.0.0.1:${echo.port}`);
    assert.equal(status, 200);
    const reply = await new Promise<string>((resolve) => {
      socket.once("data", (chunk: Buffer) => resolve(chunk.toString()));
      socket.write("ping");
    });
    assert.equal(reply, "ping");
    socket.destroy();
    await child.waitForCloses(1);
    await parent.waitForCloses(1);
    // The parent saw the real target, which proves the child asked it for a tunnel.
    assert.equal(parent.opens()[0]?.port, echo.port);
    assert.equal(child.closes()[0]?.up, 4);
  } finally {
    await child.close();
    await parent.close();
    await echo.close();
  }
});

test("close() records final byte counts for connections that are still open", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy();
  try {
    const { socket } = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
    await new Promise<void>((resolve) => {
      socket.once("data", () => resolve());
      socket.write("abc");
    });
    await harness.close();
    assert.equal(harness.closes().length, 1);
    assert.equal(harness.closes()[0]?.up, 3);
    socket.destroy();
  } finally {
    await echo.close();
  }
});

test("slow attribution never holds a connection past its timeout", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy({ attributionTimeoutMs: 30, attribute: () => new Promise(() => {}) });
  try {
    const started = Date.now();
    const { status, socket } = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
    assert.equal(status, 200);
    assert.ok(Date.now() - started < 1000);
    assert.equal(harness.opens()[0]?.proc, undefined);
    socket.destroy();
  } finally {
    await harness.close();
    await echo.close();
  }
});

test("plaintext HTTP uses its own parent proxy, and NO_PROXY hosts go direct", async () => {
  const origin = await startHttpOrigin("via parent");
  const parent = await startProxy();
  const viaParent = await startProxy({ upstream: { http: new URL(`http://127.0.0.1:${parent.port}`) } });
  const bypassing = await startProxy({ upstream: { http: new URL(`http://127.0.0.1:${parent.port}`), bypass: (host) => host === "127.0.0.1" } });
  try {
    const first = await httpThrough(viaParent.port, `http://127.0.0.1:${origin.port}/a`);
    assert.equal(first.body, "via parent");
    await parent.waitForCloses(1);
    assert.equal(parent.opens()[0]?.scheme, "http");

    const second = await httpThrough(bypassing.port, `http://127.0.0.1:${origin.port}/b`);
    assert.equal(second.body, "via parent");
    await bypassing.waitForCloses(1);
    assert.equal(parent.opens().length, 1, "a bypassed host must not reach the parent proxy");
  } finally {
    await viaParent.close();
    await bypassing.close();
    await parent.close();
    await origin.close();
  }
});

test("a tunnel that cannot be established is recorded as failed, with no bytes", async () => {
  const harness = await startProxy();
  try {
    const { status, head, socket } = await connectThrough(harness.port, `127.0.0.1:${await closedPort()}`);
    assert.equal(status, 502);
    assert.match(head, /X-Earwig: upstream-failed/);
    socket.destroy();
    await harness.waitForCloses(1);
    const close = harness.closes()[0];
    assert.equal(close?.failed, true);
    assert.deepEqual([close?.up, close?.down], [0, 0]);
    assert.ok(close?.error);
  } finally {
    await harness.close();
  }
});

test("a plaintext request that cannot connect is recorded as failed, with no bytes", async () => {
  const harness = await startProxy();
  try {
    const response = await httpThrough(harness.port, `http://127.0.0.1:${await closedPort()}/`, { method: "POST", body: "secret body" });
    assert.equal(response.status, 502);
    await harness.waitForCloses(1);
    const close = harness.closes()[0];
    assert.equal(close?.failed, true);
    assert.deepEqual([close?.up, close?.down], [0, 0], "nothing was sent, so nothing may be counted as sent");
  } finally {
    await harness.close();
  }
});

test("close() during a pending attribution still leaves one open and one close event", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy({ attributionTimeoutMs: 150, attribute: () => new Promise(() => {}) });
  try {
    const pending = connectThrough(harness.port, `127.0.0.1:${echo.port}`).then(
      (result) => result.socket.destroy(),
      () => {},
    );
    await new Promise((r) => setTimeout(r, 30));
    await harness.close();
    assert.equal(harness.opens().length, 1, "close() must wait for the handler that was mid-flight");
    assert.equal(harness.closes().length, 1);
    // The TCP connection to the host was made, so this is not a failed attempt; it just carried nothing.
    assert.deepEqual([harness.closes()[0]?.failed, harness.closes()[0]?.up, harness.closes()[0]?.error], [undefined, 0, "session ended"]);
    assert.equal(harness.events[harness.events.length - 1]?.type, "close");
    await pending;
  } finally {
    await echo.close();
  }
});

test("close() during a pending dial ends promptly and records the attempt as failed", async () => {
  // 10.255.255.1 is unroutable on most networks, so the connect hangs; where it
  // fails at once instead, the attempt is still recorded as failed.
  const harness = await startProxy({ connectTimeoutMs: 20_000 });
  const pending = connectThrough(harness.port, "10.255.255.1:81").then(
    (result) => result.socket.destroy(),
    () => {},
  );
  await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  await harness.close();
  assert.ok(Date.now() - started < 2000, "close() must not wait for the connect timeout");
  assert.equal(harness.opens().length, 1);
  assert.equal(harness.closes().length, 1);
  assert.equal(harness.closes()[0]?.failed, true);
  await pending;
});

/** A stand-in parent proxy whose replies the test scripts byte for byte. */
async function startRawServer(onData: (socket: net.Socket, chunk: Buffer) => void): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", (chunk: Buffer) => onData(socket, chunk));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

test("proxyAuth builds a Basic header and survives credentials that are not valid percent-encoding", () => {
  assert.equal(proxyAuth(new URL("http://proxy.test:3128")), undefined);
  assert.equal(proxyAuth(new URL("http://user:p%40ss@proxy.test:3128")), `Basic ${Buffer.from("user:p@ss").toString("base64")}`);
  assert.equal(proxyAuth(new URL("http://user:50%off@proxy.test:3128")), `Basic ${Buffer.from("user:50%off").toString("base64")}`);
});

test("bytes a parent proxy sends in the same packet as its 200 reach the client", async () => {
  // Some servers speak first. If the greeting rides along with the parent's reply it must not be dropped.
  const parent = await startRawServer((socket) => socket.write("HTTP/1.1 200 Connection Established\r\n\r\nGREETING"));
  const harness = await startProxy({
    upstream: { tunnel: new URL(`http://user:50%off@127.0.0.1:${parent.port}`) },
    attributionTimeoutMs: 500,
    attribute: () => new Promise((resolve) => setTimeout(() => resolve(undefined), 60)),
  });
  try {
    const { status, socket } = await connectThrough(harness.port, "speaks-first.test:25");
    assert.equal(status, 200);
    const greeting = await new Promise<string>((resolve, reject) => {
      socket.once("data", (chunk: Buffer) => resolve(chunk.toString()));
      setTimeout(() => reject(new Error("the greeting never arrived")), 1500);
    });
    assert.equal(greeting, "GREETING");
    socket.destroy();
    await harness.waitForCloses(1);
    assert.equal(harness.closes()[0]?.down, 8);
  } finally {
    await harness.close();
    await parent.close();
  }
});

test("a host that resets the connection while attribution is pending does not bring the proxy down", async () => {
  const resetter = net.createServer((socket) => socket.resetAndDestroy());
  await new Promise<void>((resolve) => resetter.listen(0, "127.0.0.1", resolve));
  const harness = await startProxy({
    attributionTimeoutMs: 500,
    attribute: () => new Promise((resolve) => setTimeout(() => resolve(undefined), 120)),
  });
  try {
    const { status } = await connectThrough(harness.port, `127.0.0.1:${(resetter.address() as net.AddressInfo).port}`);
    assert.equal(status, 502);
    await harness.waitForCloses(1);
    assert.deepEqual([harness.closes()[0]?.up, harness.closes()[0]?.down], [0, 0]);
    assert.ok(harness.closes()[0]?.error);
  } finally {
    await harness.close();
    await new Promise<void>((resolve) => resetter.close(() => resolve()));
  }
});

// Through a parent proxy, reaching the parent is not reaching the host.
for (const [name, reply, expected, outcome] of [
  ["a 407", "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 407, "failed"],
  ["a 403", "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 403, "unconfirmed"],
  ["a 404", "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 404, "unconfirmed"],
  ["a 502", "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 502, "unconfirmed"],
  ["an unforwardable status", "HTTP/1.1 099 Bad\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 502, "unconfirmed"],
  ["a reset with no answer", "", 502, "unconfirmed"],
  ["a 200", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok", 200, "reached"],
  ["a 302", "HTTP/1.1 302 Found\r\nLocation: /x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", 302, "reached"],
] as const) {
  test(`${name} through a parent proxy is recorded as ${outcome}`, async () => {
    const parent = await startRawServer((socket) => (reply ? socket.end(reply) : socket.resetAndDestroy()));
    const harness = await startProxy({ upstream: { http: new URL(`http://127.0.0.1:${parent.port}`) } });
    try {
      const response = await httpThrough(harness.port, "http://some-host.test/");
      assert.equal(response.status, expected);
      await harness.waitForCloses(1);
      assert.equal(harness.closes().length, 1);
      const close = harness.closes()[0];
      assert.equal(close?.failed, outcome === "failed" ? true : undefined);
      assert.equal(close?.unconfirmed, outcome === "unconfirmed" ? true : undefined);
      // Turned away by the parent, the request still crossed the network in the clear.
      assert.equal(close?.leftMachine, expected === 407 ? true : undefined);
      const summary = summarize({ header: { type: "session", v: 1, id: "s", startedAt: "2026-12-24T00:00:00.000Z", command: "agent", earwig: "0.1.0", platform: "test" }, opens: harness.opens(), closes: new Map(harness.closes().map((c) => [c.id, c])), directs: [], refusals: [], agents: [] });
      assert.equal(summary.hosts[0]?.plaintextSent, 1, "every one of these was sent in the clear, at least to the parent");
      if (outcome === "failed") assert.deepEqual([close?.up, close?.down], [0, 0]);
      if (outcome === "reached") assert.ok((close?.up ?? 0) > 0 && (close?.down ?? 0) > 0);
    } finally {
      await harness.close();
      await parent.close();
    }
  });
}

for (const [what, thrown] of [["an Error", new Error("routing unavailable")], ["null", null], ["undefined", undefined], ["a string", "text"], ["an object that cannot be turned into text", Object.create(null)]] as const) {
  test(`a routing rule that throws ${what} ends the request with one failed close event`, async () => {
  const harness = await startProxy({
    upstream: {
      bypass: () => {
        throw thrown;
      },
    },
  });
  try {
    const response = await httpThrough(harness.port, "http://demo.test/");
    assert.equal(response.status, 502);
    await harness.waitForCloses(1);
    assert.equal(harness.opens().length, 1);
    assert.equal(harness.closes().length, 1);
    assert.equal(harness.closes()[0]?.failed, true);
  } finally {
    await harness.close();
  }
  });
}

test("a routing rule that throws something unprintable ends a CONNECT with one failed close event", async () => {
  const awkward = {
    get message(): string {
      throw new Error("no message for you");
    },
  };
  for (const thrown of [awkward, Object.create(null), null]) {
    const harness = await startProxy({
      upstream: {
        bypass: () => {
          throw thrown;
        },
      },
    });
    try {
      const tunnel = await connectThrough(harness.port, "demo.test:443");
      assert.equal(tunnel.status, 502);
      tunnel.socket.destroy();
      await harness.waitForCloses(1);
      assert.equal(harness.opens().length, 1);
      assert.equal(harness.closes().length, 1);
      assert.equal(harness.closes()[0]?.failed, true);
    } finally {
      await harness.close();
    }
  }
});

for (const [name, reply] of [
  ["an impossible status code", "HTTP/1.1 099 Bad\r\nContent-Length: 0\r\n\r\n"],
  ["a trailer without chunking", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nTrailer: X-Foo\r\n\r\n"],
] as const) {
  test(`a host that answers with ${name} cannot take the proxy down`, async () => {
    const origin = await startRawServer((socket) => socket.end(reply));
    const harness = await startProxy();
    try {
      const response = await httpThrough(harness.port, `http://127.0.0.1:${origin.port}/`);
      assert.ok(response.status === 502 || response.status === 200, `status ${response.status}`);
      await harness.waitForCloses(1);
      // The proxy is still alive and serving.
      const again = await fetch(`http://127.0.0.1:${harness.port}/`);
      assert.equal(again.status, 400);
    } finally {
      await harness.close();
      await origin.close();
    }
  });
}

test("the open event of a tunnel says whether the host was reached", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy();
  try {
    const ok = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
    ok.socket.destroy();
    const refused = await connectThrough(harness.port, `127.0.0.1:${await closedPort()}`);
    refused.socket.destroy();
    await harness.waitForCloses(2);
    assert.deepEqual(harness.opens().map((open) => open.dialed), [true, undefined]);
  } finally {
    await harness.close();
    await echo.close();
  }
});

test("a plaintext request whose client broke off during attribution is never forwarded", async () => {
  const origin = await startHttpOrigin();
  const harness = await startProxy({
    attributionTimeoutMs: 500,
    attribute: () => new Promise((resolve) => setTimeout(() => resolve(undefined), 120)),
  });
  try {
    const client = net.connect(harness.port, "127.0.0.1");
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    client.write(`GET http://127.0.0.1:${origin.port}/secret HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\n\r\n`);
    await new Promise((r) => setTimeout(r, 30));
    client.resetAndDestroy(); // Not a normal end: see traffic.test.ts for a client that sends and leaves.
    await harness.waitForCloses(1);
    assert.equal(harness.closes()[0]?.failed, true);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(origin.requests.length, 0);
  } finally {
    await harness.close();
    await origin.close();
  }
});

test("plaintext byte counts are what went over the wire, without the headers earwig strips", async () => {
  const origin = await startHttpOrigin("x");
  const harness = await startProxy();
  try {
    const client = net.connect(harness.port, "127.0.0.1");
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    const padding = "p".repeat(4000);
    client.write(`GET http://127.0.0.1:${origin.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\nProxy-Authorization: Basic ${padding}\r\nConnection: close\r\n\r\n`);
    await harness.waitForCloses(1);
    client.destroy();
    assert.equal(origin.requests[0]?.headers["proxy-authorization"], undefined);
    assert.ok((harness.closes()[0]?.up ?? 0) < 400, `up=${harness.closes()[0]?.up}: a header that was never forwarded must not be counted`);
  } finally {
    await harness.close();
    await origin.close();
  }
});

test("a reply that is cut short closes the client's connection instead of leaving it waiting", async () => {
  const origin = await startRawServer((socket) => {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc");
    setTimeout(() => socket.destroy(), 50);
  });
  const harness = await startProxy();
  try {
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("still waiting"), 4000);
      const client = net.connect(harness.port, "127.0.0.1", () => client.write(`GET http://127.0.0.1:${origin.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\n\r\n`));
      client.on("data", () => {});
      client.on("error", () => {});
      client.once("close", () => {
        clearTimeout(timer);
        resolve("closed");
      });
    });
    assert.equal(outcome, "closed");
    await harness.waitForCloses(1);
    assert.ok(harness.closes()[0]?.error, "the close event says the reply was cut short");
  } finally {
    await harness.close();
    await origin.close();
  }
});

test("a chunked reply that is reset mid-way is not completed on the client's side", async () => {
  const origin = await startRawServer((socket) => {
    socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n");
    setTimeout(() => socket.resetAndDestroy(), 80);
  });
  const harness = await startProxy();
  try {
    const received = await new Promise<string>((resolve) => {
      let data = "";
      const timer = setTimeout(() => resolve(`still waiting: ${data}`), 4000);
      const client = net.connect(harness.port, "127.0.0.1", () => client.write(`GET http://127.0.0.1:${origin.port}/ HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\n\r\n`));
      client.on("data", (chunk) => (data += chunk.toString("latin1")));
      client.on("error", () => {});
      client.once("close", () => {
        clearTimeout(timer);
        resolve(data);
      });
    });
    assert.doesNotMatch(received, /still waiting/);
    assert.doesNotMatch(received, /\r\n0\r\n\r\n$/, "no closing chunk: the client must be able to tell the body is incomplete");
    await harness.waitForCloses(1);
  } finally {
    await harness.close();
    await origin.close();
  }
});

test("a parent proxy that answers CONNECT with another 2xx still opens the tunnel", async () => {
  const echo = await startEchoServer();
  const parent = await startRawServer((socket, chunk) => {
    if (!chunk.toString("latin1").startsWith("CONNECT ")) return;
    socket.removeAllListeners("data");
    const upstream = net.connect(echo.port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 201 Created\r\n\r\n");
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
  });
  const harness = await startProxy({ upstream: { tunnel: new URL(`http://127.0.0.1:${parent.port}`) } });
  try {
    const tunnel = await connectThrough(harness.port, "tunnel.test:443");
    assert.equal(tunnel.status, 200);
    tunnel.socket.destroy();
    await harness.waitForCloses(1);
    assert.equal(harness.opens()[0]?.dialed, true);
    assert.notEqual(harness.closes()[0]?.failed, true);
  } finally {
    await harness.close();
    await parent.close();
    await echo.close();
  }
});

test("the proxy remembers its port after it has closed", async () => {
  const harness = await startProxy();
  const port = harness.port;
  assert.ok(port > 0);
  await harness.close();
  assert.equal(harness.proxy.port, port, "a process lookup still running at shutdown needs the port");
});

test("rawPathOf keeps the path and query as the client wrote them", () => {
  assert.equal(rawPathOf("http://example.com/a/%2e%2e/b?"), "/a/%2e%2e/b?");
  assert.equal(rawPathOf("http://example.com"), "/");
  assert.equal(rawPathOf("http://example.com?x=1"), "/?x=1");
  assert.equal(rawPathOf("HTTP://user@Example.com:8080/a//b/./c?q=%20#frag"), "/a//b/./c?q=%20");
  assert.equal(rawPathOf("/not-absolute"), undefined);
  assert.equal(rawPathOf("http://example.com\\odd"), undefined, "a shape it does not expect is left to the URL parser");
});

test("a plaintext request reaches the origin with its path untouched", async () => {
  const seen: string[] = [];
  const origin = await startRawServer((socket, chunk) => {
    seen.push(chunk.toString("latin1").split("\r\n")[0] ?? "");
    socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
  });
  const harness = await startProxy();
  try {
    await new Promise<void>((resolve) => {
      const client = net.connect(harness.port, "127.0.0.1", () => client.write(`GET http://127.0.0.1:${origin.port}/a/%2e%2e/b? HTTP/1.1\r\nHost: 127.0.0.1:${origin.port}\r\nConnection: close\r\n\r\n`));
      client.on("data", () => {});
      client.on("error", () => {});
      client.once("close", () => resolve());
    });
    assert.deepEqual(seen, ["GET /a/%2e%2e/b? HTTP/1.1"]);
  } finally {
    await harness.close();
    await origin.close();
  }
});

for (const [name, reply, opens] of [
  ["a status with four digits", "HTTP/1.1 2010 Bad\r\n\r\n", false],
  ["a 100 Continue before the 200", "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n\r\n", true],
  ["a 407", "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n", false],
] as const) {
  test(`a parent proxy that answers CONNECT with ${name} ${opens ? "opens" : "does not open"} the tunnel`, async () => {
    const parent = await startRawServer((socket, chunk) => {
      if (chunk.toString("latin1").startsWith("CONNECT ")) socket.write(reply);
    });
    const harness = await startProxy({ upstream: { tunnel: new URL(`http://127.0.0.1:${parent.port}`) } });
    try {
      const tunnel = await connectThrough(harness.port, "tunnel.test:443");
      assert.equal(tunnel.status, opens ? 200 : 502);
      tunnel.socket.destroy();
      await harness.waitForCloses(1);
      assert.equal(harness.opens()[0]?.dialed === true, opens);
      assert.equal(harness.closes()[0]?.failed === true, !opens);
    } finally {
      await harness.close();
      await parent.close();
    }
  });
}
