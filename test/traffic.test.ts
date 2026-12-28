// The proxy has to behave like the wire it replaces: what a program sees
// through it must not differ from what it would see without it.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { asciiRequest } from "../src/proxy.js";
import { connectThrough, httpThrough, startEchoServer, startHttpOrigin, startProxy } from "./helpers.js";

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function startServer(onSocket: (socket: net.Socket) => void, options: net.ServerOpts = {}): Promise<{ port: number; host: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(options, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    onSocket(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    host: `127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Sends raw text to the proxy and collects the answer until the connection ends. */
function raw(port: number, text: string, encoding: BufferEncoding = "latin1"): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = net.connect(port, "127.0.0.1", () => socket.write(text, encoding));
    socket.on("data", (chunk: Buffer) => (answer += chunk.toString("latin1")));
    socket.on("error", () => {});
    socket.on("close", () => resolve(answer));
  });
}

/** Resolves with everything a socket receives until it ends, and how it ended. */
function drained(socket: net.Socket): Promise<{ bytes: number; error: string | undefined }> {
  return new Promise((resolve) => {
    let bytes = 0;
    let error: string | undefined;
    socket.on("data", (chunk: Buffer) => (bytes += chunk.length));
    socket.on("error", (e: NodeJS.ErrnoException) => (error = e.code));
    socket.on("close", () => resolve({ bytes, error }));
    socket.resume();
  });
}

/** The sockets of the proxy, for tests that have to bring one into a certain state. */
const socketsOf = (harness: Awaited<ReturnType<typeof startProxy>>) => harness.proxy as unknown as { clients: Set<net.Socket>; outbound: Set<net.Socket> };

/** Holds back what is written to a socket, as the system does when its buffers are full. Returns what lets it go. */
function holdBack(socket: net.Socket): () => void {
  const { _write: write, _writev: writev } = socket;
  let go: (() => void) | undefined;
  socket._writev = undefined;
  socket._write = (...args) => void (go = () => write.apply(socket, args));
  return () => {
    Object.assign(socket, { _write: write, _writev: writev });
    go?.();
  };
}

test("a slow reader gets all of a download after the server has closed", async () => {
  const size = 12_000_000; // More than the socket buffers in between can hold.
  const server = await startServer((socket) => socket.end(Buffer.alloc(size)));
  const harness = await startProxy();
  // Reads one chunk every 2 ms: the server is long done and gone before this is.
  const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(`CONNECT ${server.host} HTTP/1.1\r\n\r\n`));
  let bytes = 0;
  socket.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    socket.pause();
    setTimeout(() => socket.resume(), 2);
  });
  await new Promise((resolve) => socket.once("close", resolve));
  assert.equal(bytes, size + "HTTP/1.1 200 Connection Established\r\n\r\n".length);
  await harness.waitForCloses(1);
  assert.equal(harness.closes()[0]?.down, size);
  await harness.close();
  await server.close();
});

test("a connection that was cut is passed on as cut, not as finished", async () => {
  const server = await startServer((socket) => {
    socket.write("partial");
    setTimeout(() => socket.resetAndDestroy(), 100);
  });
  const harness = await startProxy();
  const { socket } = await connectThrough(harness.port, server.host);
  assert.deepEqual(await drained(socket), { bytes: 7, error: "ECONNRESET" });
  await harness.waitForCloses(1);
  assert.match(harness.closes()[0]?.error ?? "", /ECONNRESET/, "the log says why the connection ended");
  await harness.close();
  await server.close();
});

test("a request's connection to the server goes when its answer is there, also after a client that ended its side first", async () => {
  // Keeps its own side open and goes on sending, so it only notices once the other end has let go.
  let gone = false;
  const server = await startServer(
    (socket) =>
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        const more = setInterval(() => socket.write("x"), 20);
        socket.once("close", () => {
          clearInterval(more);
          gone = true;
        });
      }),
    { allowHalfOpen: true },
  );
  const harness = await startProxy();
  const socket = net.connect({ port: harness.port, host: "127.0.0.1", allowHalfOpen: true }, () => socket.end(`GET http://${server.host}/ HTTP/1.1\r\nHost: ${server.host}\r\n\r\n`));
  socket.resume();
  await harness.waitForCloses(1);
  for (let i = 0; i < 100 && !gone; i++) await pause(20);
  assert.equal(gone, true);
  socket.destroy();
  await harness.close();
  await server.close();
});

test("a server that answers before it has read an upload still gets all of it", async () => {
  // `req.pipe(file); res.end("ok")` in short. The size is more than the socket buffers in between can hold.
  const size = 6_000_000;
  let got = 0;
  const origin = http.createServer((req, res) => {
    req.on("data", (chunk: Buffer) => (got += chunk.length)).on("error", () => {});
    if (req.method === "PUT") res.writeHead(204).end();
    else res.end("ok");
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(origin.address() as net.AddressInfo).port}`;
  const harness = await startProxy();
  const framings: [string, http.OutgoingHttpHeaders][] = [
    ["POST", { "content-length": size }],
    ["PUT", { "transfer-encoding": "chunked" }],
    ["POST", { "content-length": size, expect: "100-continue" }], // As curl does for anything over 1 MB.
  ];
  for (const [closes, [method, framing]] of framings.entries()) {
    got = 0;
    const agent = new http.Agent({ keepAlive: true });
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ agent, host: "127.0.0.1", port: harness.port, method, path: `http://${host}/`, headers: { host, ...framing } }, (res) => {
        res.resume();
        assert.equal(res.headers["keep-alive"], undefined, "earwig sets no time limit on a connection of its own accord");
        // Most of the body goes out only after the whole answer is there.
        res.once("end", () => req.end(Buffer.alloc(size - 1000), () => resolve(res.statusCode)));
      });
      req.once("error", reject);
      req.write(Buffer.alloc(1000));
    });
    assert.equal(status, method === "PUT" ? 204 : 200);
    await harness.waitForCloses(closes + 1);
    // What the proxy has handed to the system is still being read here.
    for (let i = 0; i < 300 && got < size; i++) await pause(10);
    assert.equal(got, size, method);
    const close = harness.closes()[closes];
    assert.equal(close?.error, undefined);
    assert.ok((close?.up ?? 0) > size, "all of it is counted");
    agent.destroy();
  }
  await harness.close();
  origin.close();
});

test("an upload goes on after its answer when one of the two has said that it will close the connection", async () => {
  const size = 5_000_000;
  let head = "";
  let got = 0;
  // Python's http.server speaks HTTP/1.0, and its urllib always asks for the connection to be closed.
  const server = await startServer((socket) => {
    socket.on("data", (chunk: Buffer) => (got += chunk.length));
    socket.once("data", () => {
      socket.pause().write(`${head}Content-Length: 2\r\n\r\nok`);
      setTimeout(() => socket.resume(), 50);
    });
  });
  const harness = await startProxy();
  for (const [answer, version, asks] of [
    ["HTTP/1.0 200 OK\r\n", "1.1", ""],
    ["HTTP/1.1 200 OK\r\nConnection: close\r\n", "1.1", ""],
    ["HTTP/1.1 200 OK\r\n", "1.1", "Connection: close\r\n"],
    ["HTTP/1.0 200 OK\r\n", "1.0", ""],
  ] as const) {
    [head, got] = [answer, 0];
    let said = "";
    let ended = false;
    const socket = net.connect(harness.port, "127.0.0.1", () => {
      socket.write(`POST http://${server.host}/ HTTP/${version}\r\nHost: ${server.host}\r\n${asks}Content-Length: ${size}\r\n\r\n`);
      socket.write(Buffer.alloc(size));
    });
    socket.on("data", (chunk: Buffer) => (said += chunk)).on("end", () => (ended = true)).on("error", () => {});
    const what = `${answer.slice(0, 40)} to HTTP/${version} ${asks}`;
    for (let i = 0; i < 300 && got < size; i++) await pause(10);
    assert.ok(got > size, `${got} bytes arrived: ${what}`);
    assert.match(said, /^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\nok$/, what);
    const closes = asks !== "" || version === "1.0";
    for (let i = 0; i < 100 && ended !== closes; i++) await pause(10);
    assert.equal(ended, closes, `the client that asked for it is hung up on: ${what}`);
    socket.destroy();
  }
  await harness.waitForCloses(4);
  assert.deepEqual(harness.closes().map((close) => [close.error, close.up > size]), Array(4).fill([undefined, true]));
  await harness.close();
  await server.close();
});

test("a server that breaks off an upload it has answered costs the client nothing, and is told when the client will close", async () => {
  const heads: string[] = [];
  const server = await startServer((socket) =>
    socket.once("data", (chunk: Buffer) => {
      heads.push(chunk.toString("latin1"));
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      setTimeout(() => socket.resetAndDestroy(), 50);
    }),
  );
  const harness = await startProxy();
  const ask = async (header: string) => {
    let answer = "";
    let error = "";
    const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(`POST http://${server.host}/ HTTP/1.1\r\nHost: ${server.host}\r\n${header}Content-Length: 100000\r\n\r\nabc`));
    socket.on("data", (chunk: Buffer) => (answer += chunk)).on("error", (e) => (error = e.message));
    await pause(200);
    socket.destroy();
    return { answered: answer.endsWith("ok"), error };
  };
  assert.deepEqual(await ask(""), { answered: true, error: "" });
  assert.deepEqual(await ask("Connection: close\r\n"), { answered: true, error: "" });
  assert.match(heads[0] ?? "", /\r\nconnection: keep-alive\r\n/i);
  assert.match(heads[1] ?? "", /\r\nconnection: close\r\n/i);
  await harness.waitForCloses(2);
  assert.deepEqual(harness.closes().map((close) => close.error), [undefined, undefined], "the host did answer");
  await harness.close();
  await server.close();
});

test("the end of an upload arrives when the client leaves as soon as it is done", async () => {
  const size = 50_000;
  let got = 0;
  const server = await startServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      got -= chunk.indexOf("\r\n\r\n") + 4;
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    socket.on("data", (chunk: Buffer) => (got += chunk.length));
  });
  const harness = await startProxy();
  const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(`POST http://${server.host}/ HTTP/1.1\r\nHost: ${server.host}\r\nContent-Length: ${size}\r\n\r\nabc`));
  await new Promise((resolve) => socket.once("data", resolve));
  const [wire] = socketsOf(harness).outbound;
  assert.ok(wire);
  const letGo = holdBack(wire);
  socket.end(Buffer.alloc(size - 3));
  await new Promise((resolve) => socket.once("close", resolve));
  await pause(50);
  assert.equal(socketsOf(harness).clients.size, 0, "the proxy has seen it leave");
  letGo();
  await harness.waitForCloses(1);
  for (let i = 0; i < 100 && got < size; i++) await pause(10);
  assert.equal(got, size);
  assert.deepEqual([harness.closes()[0]?.error, (harness.closes()[0]?.up ?? 0) > size], [undefined, true]);
  await harness.close();
  await server.close();
});

test("only what went out is counted as sent", async () => {
  const harness = await startProxy();
  // The session ends while a server does not read: the kernel's buffers are full, and what never left earwig was not sent.
  let arrived = 0;
  let listen = () => {};
  const over = new Promise<void>((resolve) => (listen = resolve));
  let deafSocket: net.Socket | undefined;
  const deaf = await startServer((server) => {
    deafSocket = server;
    server.on("data", (chunk: Buffer) => (arrived += chunk.length)).once("close", listen);
    server.once("data", () => server.pause().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
  });
  const head = `POST http://${deaf.host}/ HTTP/1.1\r\nHost: ${deaf.host}\r\nContent-Length: 50000000\r\n\r\n`;
  const quitter = net.connect(harness.port, "127.0.0.1", () => quitter.write(Buffer.concat([Buffer.from(head), Buffer.alloc(20_000_000)])));
  quitter.on("error", () => {}).resume();
  await pause(300);
  await harness.close();
  deafSocket?.resume();
  await over;
  const up = harness.closes()[0]?.up ?? Infinity;
  assert.ok(up > 0 && up <= arrived, `${up} counted, ${arrived} arrived`);
  await deaf.close();
});

test("a server's connection does not outlast a client that left with its answer unread", async () => {
  let open = 0;
  const server = await startServer((socket) => {
    open++;
    socket.once("close", () => open--);
    // More than the proxy passes on without waiting for the client, and no more than it reads ahead.
    socket.once("data", () => socket.write(`HTTP/1.1 200 OK\r\nContent-Length: 131000\r\n\r\n${"x".repeat(131_000)}`));
  });
  const harness = await startProxy();
  // One would do, but Node closes some of them without being told.
  const sockets = Array.from({ length: 10 }, () => net.connect(harness.port, "127.0.0.1"));
  for (const socket of sockets) socket.on("error", () => {});
  const { clients, outbound } = socketsOf(harness);
  for (let i = 0; i < 200 && clients.size < sockets.length; i++) await pause(5);
  for (const client of clients) holdBack(client);
  for (const socket of sockets) socket.write(`POST http://${server.host}/ HTTP/1.1\r\nHost: ${server.host}\r\nContent-Length: 3\r\n\r\nabc`);
  const arrived = () => [...outbound].filter((wire) => wire.bytesRead > 131_000).length;
  for (let i = 0; i < 200 && arrived() < sockets.length; i++) await pause(5);
  assert.deepEqual([arrived(), harness.closes().length], [sockets.length, 0], "the answers are here, and no client has got one");
  for (const socket of sockets) socket.resetAndDestroy();
  await harness.waitForCloses(sockets.length);
  for (let i = 0; i < 100 && open > 0; i++) await pause(10);
  assert.equal(open, 0);
  await harness.close();
  await server.close();
});

test("a client that leaves an upload half-way, after its answer, is not waited for", async () => {
  let gone = false;
  const origin = http.createServer((req, res) => {
    req.on("error", () => {}).resume();
    req.socket.once("close", () => (gone = true));
    res.end("ok");
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(origin.address() as net.AddressInfo).port}`;
  const harness = await startProxy();
  const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(`POST http://${host}/ HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 100000\r\n\r\nabc`));
  await new Promise((resolve) => socket.once("data", resolve));
  assert.equal(harness.closes().length, 0, "the upload is not over yet");
  socket.destroy();
  await harness.waitForCloses(1);
  for (let i = 0; i < 100 && !gone; i++) await pause(10);
  assert.equal(gone, true, "the server hears of it");
  // One that stays, but sends what is no part of an upload, is hung up on.
  const garbled = net.connect(harness.port, "127.0.0.1", () => garbled.write(`POST http://${host}/ HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n`));
  garbled.once("data", () => garbled.write("this is no chunk\r\n")).on("error", () => {});
  await new Promise((resolve) => garbled.once("close", resolve));
  await harness.waitForCloses(2);
  await harness.close();
  origin.close();
});

test("an upload that is cut short because its client left does not wait for the rest", async () => {
  let gone = false;
  const server = await startServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      if (chunk.toString("latin1", 0, 3) === "GET") return void socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      socket.once("close", () => (gone = true));
      socket.write("HTTP/1.1 204 No Content\r\n\r\n");
    });
  });
  const harness = await startProxy();
  const head = (method: string, length = "") => `${method} http://${server.host}/ HTTP/1.1\r\nHost: ${server.host}\r\n${length}\r\n`;
  const socket = net.connect(harness.port, "127.0.0.1");
  socket.on("error", () => {});
  await new Promise((resolve) => socket.once("connect", resolve));
  for (let i = 0; i < 100 && socketsOf(harness).clients.size === 0; i++) await pause(5);
  const [client] = socketsOf(harness).clients;
  assert.ok(client);
  // The answer to the upload waits behind one that the client does not take.
  holdBack(client);
  socket.write(head("GET"));
  await harness.waitForCloses(1);
  socket.write(head("POST", "Content-Length: 100003\r\n") + "abc");
  await pause(100);
  const wire = [...socketsOf(harness).outbound].at(-1);
  assert.ok(wire);
  // One part of the rest is on its way to the server, the other is still in the request when Node throws that away.
  const letGo = holdBack(wire);
  socket.write(Buffer.alloc(100_000));
  await pause(100);
  assert.equal(harness.closes().length, 1);
  socket.resetAndDestroy();
  await pause(50);
  letGo();
  await harness.waitForCloses(2);
  for (let i = 0; i < 100 && !gone; i++) await pause(10);
  assert.equal(gone, true);
  await harness.close();
  await server.close();
});

test("each direction of a tunnel ends by itself", async () => {
  // The server finishes sending at once and goes on receiving.
  let received = 0;
  const server = await startServer(
    (socket) => {
      socket.end("done");
      socket.on("data", (chunk: Buffer) => (received += chunk.length));
    },
    { allowHalfOpen: true },
  );
  const harness = await startProxy();
  const { socket } = await connectThrough(harness.port, server.host);
  socket.allowHalfOpen = true;
  socket.resume();
  await new Promise((resolve) => socket.once("end", resolve));
  socket.end(Buffer.alloc(300_000));
  await harness.waitForCloses(1);
  // What the proxy has handed to the system is still being read here.
  for (let i = 0; i < 100 && received < 300_000; i++) await pause(10);
  assert.equal(received, 300_000);
  assert.deepEqual([harness.closes()[0]?.up, harness.closes()[0]?.down], [300_000, 4]);
  await harness.close();
  await server.close();
});

test("sent and received are counted exactly, including bytes that came with the CONNECT request", async () => {
  const server = await startServer((socket) => {
    let got = 0;
    socket.on("data", (chunk: Buffer) => {
      got += chunk.length;
      if (got === 1005) socket.end(Buffer.alloc(30));
    });
  });
  const harness = await startProxy();
  const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(`CONNECT ${server.host} HTTP/1.1\r\n\r\nhello`));
  await new Promise((resolve) => socket.once("data", resolve));
  socket.write(Buffer.alloc(1000));
  await drained(socket);
  await harness.waitForCloses(1);
  assert.deepEqual([harness.closes()[0]?.up, harness.closes()[0]?.down], [1005, 30]);
  await harness.close();
  await server.close();
});

test("plaintext requests are counted one by one, each with its own bytes, directly and through a parent proxy", async () => {
  const wire: { read: number; written: number }[] = [];
  const reply = "HTTP/1.1 200 OK\r\nContent-Length: 2000\r\nConnection: close\r\n\r\n" + "x".repeat(2000);
  const server = await startServer((socket) => {
    socket.on("close", () => wire.push({ read: socket.bytesRead, written: socket.bytesWritten }));
    socket.once("data", () => socket.end(reply));
  });
  const direct = await startProxy();
  // The same server also plays the parent proxy: it answers whatever it is asked.
  const chained = await startProxy({ upstream: { http: new URL(`http://user:pw@${server.host}`) } });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  for (const harness of [direct, chained]) {
    for (const path of ["/a", "/a-longer-path"]) {
      await new Promise<void>((resolve, reject) => {
        http.get({ host: "127.0.0.1", port: harness.port, path: `http://${harness === direct ? server.host : "host.test"}${path}`, agent }, (res) => res.resume().on("end", resolve)).on("error", reject);
      });
    }
    await harness.waitForCloses(2);
  }
  await pause(50);
  assert.deepEqual([...direct.closes(), ...chained.closes()].map((c) => ({ read: c.up, written: c.down })), wire);
  assert.ok(wire.every((w) => w.written === reply.length && w.read < 400));
  agent.destroy();
  await direct.close();
  await chained.close();
  await server.close();
});

test("the time limit is for connecting only: an answer or an idle tunnel may take longer", async () => {
  const origin = await startHttpOrigin("late", () => pause(500));
  const echo = await startEchoServer();
  const harness = await startProxy({ connectTimeoutMs: 150 });
  const [response, tunnel] = await Promise.all([httpThrough(harness.port, `http://127.0.0.1:${origin.port}/`), connectThrough(harness.port, `127.0.0.1:${echo.port}`)]);
  assert.deepEqual([response.status, response.body], [200, "late"]);
  tunnel.socket.write("still there?");
  assert.equal(await new Promise((resolve) => tunnel.socket.once("data", (chunk: Buffer) => resolve(String(chunk)))), "still there?");
  tunnel.socket.destroy();
  await harness.close();
  await echo.close();
  await origin.close();
});

test("a parent proxy that accepts and never answers is given up after the time limit", async () => {
  const silent = await startServer((socket) => socket.resume());
  const harness = await startProxy({ connectTimeoutMs: 150, upstream: { tunnel: new URL(`http://${silent.host}`) } });
  const { status, socket } = await connectThrough(harness.port, "host.test:443");
  socket.destroy();
  assert.equal(status, 502);
  await harness.waitForCloses(1);
  assert.equal(harness.closes()[0]?.error, "connect timeout");
  await harness.close();
  await silent.close();
});

test("response headers are passed on before the first byte of the body", async () => {
  const server = await startServer((socket) => socket.once("data", () => socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Case: Kept\r\n\r\n")));
  const harness = await startProxy();
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: harness.port, path: `http://${server.host}/` }, resolve).on("error", reject);
  });
  assert.equal(res.headers["content-type"], "text/event-stream");
  assert.ok(res.rawHeaders.includes("X-Case"), "header names keep their case");
  res.destroy();
  await harness.close();
  await server.close();
});

test("an upload that the server refuses half-way still gets the server's answer", async () => {
  const server = await startServer((socket) => socket.once("data", () => socket.end("HTTP/1.1 413 Too Large\r\nContent-Length: 7\r\nConnection: close\r\n\r\ntoo big")));
  const harness = await startProxy();
  for (let i = 0; i < 5; i++) {
    const response = await httpThrough(harness.port, `http://${server.host}/`, { method: "POST", body: "x".repeat(3_000_000) });
    assert.deepEqual([response.status, response.body], [413, "too big"]);
  }
  await harness.close();
  await server.close();
});

test("a plaintext WebSocket is relayed, and a refused one does not open a way to other hosts", async () => {
  let asked = "";
  const server = await startServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      asked = chunk.toString("latin1");
      if (asked.startsWith("GET /no")) {
        socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        socket.on("data", () => socket.end("REACHED"));
        setTimeout(() => socket.end(), 200);
        return;
      }
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      socket.on("data", (frame: Buffer) => socket.end(`echo ${frame}`));
    });
  });
  const harness = await startProxy();
  const handshake = (path: string) => `GET http://${server.host}${path} HTTP/1.1\r\nHost: ${server.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic eDp5\r\n\r\n`;
  const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(handshake("/chat?x=1")));
  assert.match(String(await new Promise((resolve) => socket.once("data", resolve))), /^HTTP\/1\.1 101/);
  assert.match(asked, /^GET \/chat\?x=1 HTTP\/1\.1\r\n/);
  assert.match(asked, /\r\nUpgrade: websocket\r\n/);
  assert.doesNotMatch(asked, /proxy-/i, "what was meant for the proxy stays here");
  socket.write("frame");
  assert.equal(String(await new Promise((resolve) => socket.once("data", resolve))), "echo frame");
  await harness.waitForCloses(1);
  assert.deepEqual([harness.opens()[0]?.scheme, harness.opens()[0]?.host], ["http", "127.0.0.1"]);

  const answer = await raw(harness.port, handshake("/no") + "GET http://other.test/ HTTP/1.1\r\nHost: other.test\r\n\r\n");
  assert.match(answer, /^HTTP\/1\.1 403/);
  assert.doesNotMatch(answer, /REACHED/);
  // One that hangs up without a word.
  const mute = await startServer((s) => s.once("data", () => s.end()));
  assert.match(await raw(harness.port, handshake("/").replaceAll(server.host, mute.host)), /^HTTP\/1\.1 502/);
  await harness.waitForCloses(3);
  await mute.close();
  // A client that gives up before the server has answered does not leave a connection behind.
  let left = false;
  const thinking = await startServer((s) => s.resume().on("close", () => (left = true)));
  const impatient = net.connect(harness.port, "127.0.0.1", () => impatient.write(handshake("/").replaceAll(server.host, thinking.host)));
  await pause(100);
  impatient.destroy();
  await harness.waitForCloses(4);
  await pause(50);
  assert.equal(left, true);
  await thinking.close();
  await harness.close();
  await server.close();

  const blocking = await startProxy({ policy: { block: ["127.0.0.1"] } });
  assert.match(await raw(blocking.port, handshake("/chat")), /^HTTP\/1\.1 403 [\s\S]*X-Earwig: blocked/);
  assert.deepEqual(blocking.opens().map((o) => o.action), ["block"]);
  await blocking.close();
});

test("one connection is looked up once, however many requests it carries", async () => {
  let lookups = 0;
  const origin = await startHttpOrigin("ok");
  const harness = await startProxy({ attribute: async () => (++lookups === 1 ? undefined : { pid: 7, label: "curl", chain: ["curl"] }) });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  for (let i = 0; i < 4; i++) await new Promise((resolve) => http.get({ host: "127.0.0.1", port: harness.port, path: `http://127.0.0.1:${origin.port}/`, agent }, (res) => res.resume().on("end", resolve)));
  assert.equal(lookups, 2, "asked again after an answer that named nobody, and not after one that did");
  assert.deepEqual(harness.opens().map((o) => o.proc?.label), [undefined, "curl", "curl", "curl"]);
  agent.destroy();
  await harness.close();
  await origin.close();
});

test("a process name that comes too late for the open event is still recorded", async () => {
  const echo = await startEchoServer();
  const harness = await startProxy({ attributionTimeoutMs: 20, attribute: () => pause(150).then(() => ({ pid: 7, label: "slow", chain: ["slow"] })) });
  const { socket } = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
  socket.destroy();
  await harness.close(); // Waits for the lookup, within limits.
  assert.equal(harness.opens()[0]?.proc, undefined);
  assert.deepEqual(harness.events.filter((e) => e.type === "proc"), [{ type: "proc", id: 1, proc: { pid: 7, label: "slow", chain: ["slow"] } }]);
  await echo.close();
});

test("host names and paths written in UTF-8 are accepted and judged like their ASCII form", async () => {
  assert.equal(asciiRequest(Buffer.from("CONNECT bücher.test:443 HTTP/1.1\r\nHost: x\r\n\r\n")).toString(), "CONNECT xn--bcher-kva.test:443 HTTP/1.1\r\nHost: x\r\n\r\n");
  assert.equal(asciiRequest(Buffer.from("GET http://bücher.test/ä?q=ü HTTP/1.1\r\n\r\n")).toString(), "GET http://xn--bcher-kva.test/%C3%A4?q=%C3%BC HTTP/1.1\r\n\r\n");
  const plain = Buffer.from("GET http://a.test/ HTTP/1.1\r\n\r\nbody \xff", "latin1");
  assert.equal(asciiRequest(plain), plain, "nothing to change, nothing copied");
  const harness = await startProxy({ policy: { block: ["bücher.test"] } });
  assert.match(await raw(harness.port, "CONNECT bücher.test:443 HTTP/1.1\r\n\r\n", "utf8"), /^HTTP\/1\.1 403/);
  assert.deepEqual(harness.opens().map((o) => [o.host, o.action]), [["xn--bcher-kva.test", "block"]]);
  await harness.close();
});

test("requests for schemes that earwig cannot fetch are recorded and get no made-up answer", async () => {
  const harness = await startProxy();
  assert.equal(await raw(harness.port, "GET ftp://files.test/a.txt HTTP/1.1\r\nHost: files.test\r\n\r\n"), "", "an HTTP answer would be saved as the file");
  assert.deepEqual(harness.opens().map((o) => [o.host, o.port]), [["files.test", 21]]);
  assert.equal(harness.closes()[0]?.failed, true);
  await harness.close();
});

test("headers of 100 kB pass in both directions", async () => {
  const big = "h".repeat(100_000);
  const server = await startServer((socket) => {
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (text.includes("\r\n\r\n")) socket.end(`HTTP/1.1 200 OK\r\nX-Big: ${big}\r\nContent-Length: ${text.includes(big) ? 3 : 0}\r\nConnection: close\r\n\r\nyes`);
    });
  });
  const harness = await startProxy();
  const answer = await raw(harness.port, `GET http://${server.host}/ HTTP/1.1\r\nHost: x\r\nX-Big: ${big}\r\nConnection: close\r\n\r\n`);
  assert.match(answer, /^HTTP\/1\.1 200 OK/);
  assert.ok(answer.includes(big) && answer.endsWith("yes"));
  await harness.close();
  await server.close();
});

test("the user's own proxy gets its credentials, is skipped for NO_PROXY hosts, and hosts never see proxy headers", async () => {
  const seen: http.IncomingMessage[] = [];
  const parent = http.createServer((req, res) => {
    seen.push(req);
    res.end("parent");
  });
  parent.on("connect", (req, socket) => {
    seen.push(req);
    socket.end("HTTP/1.1 200 OK\r\n\r\n");
  });
  await new Promise<void>((resolve) => parent.listen(0, "127.0.0.1", resolve));
  const url = new URL(`http://user:p%40ss@127.0.0.1:${(parent.address() as net.AddressInfo).port}`);
  const origin = await startHttpOrigin("origin");
  const harness = await startProxy({ upstream: { tunnel: url, http: url, bypass: (host) => host === "127.0.0.1" } });
  const auth = `Basic ${Buffer.from("user:p@ss").toString("base64")}`;
  const ask = (path: string) => raw(harness.port, `GET ${path} HTTP/1.1\r\nHost: x\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic Y2xpZW50\r\nConnection: close\r\n\r\n`);

  (await connectThrough(harness.port, "host.test:443")).socket.destroy();
  assert.match(await ask("http://host.test/x"), /parent$/);
  assert.deepEqual(seen.map((req) => [req.url, req.headers["proxy-authorization"]]), [["host.test:443", auth], ["http://host.test/x", auth]]);

  assert.match(await ask(`http://127.0.0.1:${origin.port}/`), /origin/);
  const tunnel = await connectThrough(harness.port, `127.0.0.1:${origin.port}`);
  assert.equal(tunnel.status, 200);
  tunnel.socket.destroy();
  const origin2 = await startServer((socket) => socket.once("data", () => socket.end("HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n")));
  assert.match(await raw(harness.port, `GET http://${origin2.host}/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`), /^HTTP\/1\.1 426/);
  await origin2.close();
  // The answer to TRACE repeats the request, so it would show the password to whoever asked.
  await raw(harness.port, "TRACE http://host.test/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
  await raw(harness.port, "GET http://host.test/chat HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  assert.deepEqual(seen.splice(2).map((req) => [req.method, req.headers["proxy-authorization"]]), [["TRACE", undefined], ["GET", auth]]);
  assert.equal(seen.length, 2, "NO_PROXY hosts do not go through the parent, in a tunnel, in plaintext or for a WebSocket");
  for (const name of ["proxy-connection", "proxy-authorization"]) assert.equal(origin.requests[0]?.headers[name], undefined, name);
  await harness.close();
  await origin.close();
  parent.close();
});

test("a tunnel whose one side ended before it was set up passes that on", async () => {
  // Finding the process takes longer here than either side stays.
  const slowly = { attributionTimeoutMs: 1000, attribute: () => pause(120).then(() => undefined) };
  const closing = await startServer((socket) => socket.end());
  let hungUp = false;
  const patient = await startServer((socket) => socket.resume().on("end", () => (hungUp = true)));
  const harness = await startProxy(slowly);
  const answers = await Promise.all([1, 2, 3].map(() => Promise.race([raw(harness.port, `CONNECT ${closing.host} HTTP/1.1\r\n\r\n`), pause(3000).then(() => "still waiting")])));
  for (const answer of answers) assert.match(answer, /^HTTP\/1\.1 200/);

  const impatient = net.connect(harness.port, "127.0.0.1", () => impatient.end(`CONNECT ${patient.host} HTTP/1.1\r\n\r\n`));
  impatient.on("error", () => {}).resume();
  await harness.waitForCloses(4);
  assert.equal(hungUp, true);
  await harness.close();
  await closing.close();
  await patient.close();
});

test("response headers keep their bytes, whatever they mean", async () => {
  const headers = "Location: /한글.txt\r\nContent-Disposition: attachment; filename=\"보고서.txt\"\r\nX-Latin: caf\xe9\r\n";
  const bytes = Buffer.concat([Buffer.from(headers.slice(0, headers.indexOf("X-Latin")), "utf8"), Buffer.from("X-Latin: caf\xe9\r\n", "latin1")]);
  const server = await startServer((socket) => socket.once("data", () => {
    socket.write(Buffer.concat([Buffer.from("HTTP/1.1 302 Found\r\n"), bytes, Buffer.from("Content-Length: 2\r\nConnection: close\r\n\r\n")]));
    setTimeout(() => socket.end("ok"), 50);
  }));
  const harness = await startProxy();
  const answer = await raw(harness.port, `GET http://${server.host}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  assert.ok(answer.includes(bytes.toString("latin1")), answer);
  assert.match(answer, /ok$/);
  await harness.close();
  await server.close();
});

test("a request that only works on a new connection makes a used one close, after the answer before it", async () => {
  const origin = await startHttpOrigin("first answer", () => pause(80));
  const harness = await startProxy();
  const first = `GET http://127.0.0.1:${origin.port}/one HTTP/1.1\r\nHost: x\r\n\r\n`;
  const seconds = {
    "a path in UTF-8": `GET http://127.0.0.1:${origin.port}/둘째 HTTP/1.1\r\nHost: x\r\n\r\n`,
    "a WebSocket": `GET http://127.0.0.1:${origin.port}/ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
  };
  for (const [name, second] of Object.entries(seconds)) {
    // At once, and after the first answer has arrived.
    assert.match(await raw(harness.port, first + second, "utf8"), /^HTTP\/1\.1 200[^]*first answer\r?\n?(0\r\n\r\n)?$/, `${name}, sent early`);
    const answer = await new Promise<string>((resolve) => {
      let text = "";
      const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(first));
      socket.on("data", (chunk: Buffer) => {
        if (!text) setTimeout(() => socket.write(second, "utf8"), 50);
        text += chunk.toString("latin1");
      });
      socket.on("close", () => resolve(text));
    });
    assert.equal(answer.match(/HTTP\/1\.1/g)?.length, 1, `${name}: no answer was made up`);
  }
  assert.ok(origin.requests.every((request) => request.url === "/one"));
  // On a connection of its own the same request is fine.
  assert.match(await raw(harness.port, seconds["a path in UTF-8"].replace("\r\n\r\n", "\r\nConnection: close\r\n\r\n"), "utf8"), /^HTTP\/1\.1 200/);
  await harness.close();
  await origin.close();
});

test("after a refused WebSocket, a new request on the same connection ends it instead of being swallowed", async () => {
  const server = await startServer((socket) => socket.on("data", () => socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")));
  const harness = await startProxy();
  const handshake = `GET http://${server.host}/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
  const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(handshake));
  let answer = "";
  socket.on("data", (chunk: Buffer) => {
    answer += chunk;
    socket.write(handshake);
  });
  const ended = await Promise.race([new Promise((resolve) => socket.once("close", () => resolve("closed"))), pause(2000).then(() => "still open")]);
  assert.equal(ended, "closed");
  assert.equal(answer.match(/401/g)?.length, 1);
  await harness.close();
  await server.close();
});

test("a client that finished sending gets its answer, and one that did not wait has still sent its request", async () => {
  let got = 0;
  let heardEnd = false;
  let heardFirst = false;
  const server = await startServer((socket) => {
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk;
      if (!text.endsWith("hello")) return;
      got += 1;
      setTimeout(() => {
        heardFirst = heardEnd;
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
      }, 100);
    });
    socket.on("end", () => (heardEnd = true));
  }, { allowHalfOpen: true });
  const harness = await startProxy({ attributionTimeoutMs: 1000, attribute: () => pause(60).then(() => undefined) });
  const request = `POST http://${server.host}/ HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello`;
  const answer = await new Promise<string>((resolve) => {
    let text = "";
    const socket = net.connect({ port: harness.port, host: "127.0.0.1", allowHalfOpen: true }, () => socket.end(request));
    socket.on("data", (chunk: Buffer) => (text += chunk));
    socket.on("end", () => resolve(text));
  });
  assert.match(answer, /^HTTP\/1\.1 200[^]*ok$/);
  assert.equal(heardFirst, true, "the server learns that the client has finished, so it can stop working for one that has gone");
  assert.equal(harness.closes()[0]?.error, undefined);

  // The same when the client gives up later, while the server is at work on the answer.
  let cancelled = false;
  const busy = await startServer((socket) => socket.resume().on("end", () => {
    cancelled = true;
    socket.end();
  }), { allowHalfOpen: true });
  const impatient = net.connect(harness.port, "127.0.0.1", () => impatient.write(request.replace(server.host, busy.host)));
  impatient.on("error", () => {}).resume();
  await pause(150);
  assert.equal(cancelled, false);
  impatient.end();
  await harness.waitForCloses(2);
  assert.equal(cancelled, true);
  await busy.close();

  await new Promise<void>((resolve) => {
    const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(request, () => socket.destroy()));
    socket.on("close", () => resolve());
  });
  await pause(10);
  await harness.proxy.drain();
  await harness.close();
  for (let i = 0; i < 50 && got < 2; i++) await pause(10);
  assert.equal(got, 2);
  assert.deepEqual(harness.closes().map((close) => close.failed), [undefined, undefined, undefined]);
  await server.close();
});

test("an answer that has no body arrives, even when the server sends one after it", async () => {
  const harness = await startProxy();
  for (const [method, status] of [["HEAD", 200], ["GET", 204], ["GET", 304]] as const) {
    const server = await startServer((socket) => socket.once("data", () => socket.end(`HTTP/1.1 ${status} Fine\r\nContent-Length: 2\r\n\r\nno`)));
    const answer = await raw(harness.port, `${method} http://${server.host}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} Fine\r\n[^]*\r\n\r\n$`), `${method} ${status}`);
    await server.close();
  }
  await harness.waitForCloses(3);
  assert.deepEqual(harness.closes().map((close) => close.error), [undefined, undefined, undefined]);
  await harness.close();
});

test("an answer that breaks off is an error of the host as long as somebody was there to read it", async () => {
  const harness = await startProxy();
  const server = await startServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      if (chunk.includes("/silent")) return socket.once("end", () => socket.end());
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nabc");
      return setTimeout(() => socket.resetAndDestroy(), 80);
    });
  }, { allowHalfOpen: true });
  const request = `GET http://${server.host}/ HTTP/1.1\r\nHost: x\r\n\r\n`;
  const ask = (then: (socket: net.Socket) => void) =>
    new Promise<string | undefined>((resolve) => {
      const socket = net.connect({ port: harness.port, host: "127.0.0.1", allowHalfOpen: true }, () => then(socket));
      let code: string | undefined;
      socket.on("error", (error: NodeJS.ErrnoException) => (code = error.code)).on("close", () => resolve(code)).resume();
    });
  // Waiting with its own side open, waiting after it has finished sending, and gone before there was an answer.
  assert.equal(await ask((socket) => socket.write(request)), "ECONNRESET");
  assert.equal(await ask((socket) => socket.end(request)), "ECONNRESET");
  await ask((socket) => socket.write(request.replace("/ ", "/silent "), () => setTimeout(() => socket.destroy(), 20)));
  await harness.waitForCloses(3);
  const [open, finished, gone] = harness.closes().map((close) => close.error);
  assert.ok(open);
  assert.equal(finished, open);
  assert.equal(gone, undefined);
  await harness.close();
  await server.close();
});

test("data that is no request ends a used connection at once, however much of it there is", async () => {
  const warnings: string[] = [];
  const onWarning = (warning: Error) => warnings.push(warning.message);
  process.on("warning", onWarning);
  const harness = await startProxy();
  // An answer is on its way: it still arrives, and the noise after the request causes nothing else.
  const slow = await startHttpOrigin("answer", () => pause(400));
  const noisy = await new Promise<string>((resolve) => {
    let text = "";
    const socket = net.connect(harness.port, "127.0.0.1", () => {
      socket.write(`GET http://127.0.0.1:${slow.port}/ HTTP/1.1\r\nHost: x\r\n\r\n`);
      let sent = 0;
      const timer = setInterval(() => (sent++ < 15 ? socket.write("\u0001rubbish\r\n") : clearInterval(timer)), 10);
    });
    socket.on("data", (chunk: Buffer) => (text += chunk)).on("error", () => {}).on("close", () => resolve(text));
  });
  assert.match(noisy, /answer/);
  assert.deepEqual(warnings, []);
  process.off("warning", onWarning);
  // An upload that turns into noise half-way can never be finished, so nothing is worth waiting for.
  const quick = await startHttpOrigin("answer");
  const spoiled = await new Promise<string>((resolve) => {
    let text = "";
    const socket = net.connect(harness.port, "127.0.0.1", () => socket.write(`GET http://127.0.0.1:${quick.port}/ HTTP/1.1\r\nHost: x\r\n\r\n`));
    socket.once("data", () => socket.write(`POST http://127.0.0.1:${quick.port}/ HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\nno chunk size\r\n`));
    socket.on("data", (chunk: Buffer) => (text += chunk)).on("error", () => {}).on("close", () => resolve(text));
  });
  assert.equal(spoiled.match(/HTTP\/1\.1/g)?.length, 1, "one answer, to the first request");
  await harness.close();
  await slow.close();
  await quick.close();
});

test("a blocked tunnel is recorded with the process that asked for it", async () => {
  const harness = await startProxy({ policy: { block: ["blocked.test"] }, attribute: async () => ({ pid: 7, label: "agent", chain: ["agent"] }) });
  (await connectThrough(harness.port, "blocked.test:443")).socket.destroy();
  await harness.waitForCloses(1);
  assert.equal(harness.opens()[0]?.proc?.label, "agent");
  await harness.close();
});

test("the proxy is reachable from this machine only", async () => {
  const harness = await startProxy();
  assert.equal(harness.proxy.address, "127.0.0.1");
  await harness.close();
});

test("drain() waits for what a finished command left behind, and for nothing else", async () => {
  const slow = await startHttpOrigin("late", () => pause(700));
  const echo = await startEchoServer();
  const harness = await startProxy();
  const started = Date.now();
  assert.equal(await harness.proxy.drain(), "done");
  assert.ok(Date.now() - started < 200, "nothing is open, so there is nothing to wait for");
  let running = true;
  let told = 0;
  setTimeout(() => (running = false), 1150);
  assert.equal(await harness.proxy.drain({ expecting: () => running, onWaiting: () => (told += 1) }), "done", "a process that is still there may be about to connect");
  assert.deepEqual([running, told], [false, 0], "and as long as it has not, there is no connection to speak of");
  assert.equal(await harness.proxy.drain({ expecting: () => true, idleMs: 150 }), "idle", "but it is not waited for without end");

  const pending = raw(harness.port, `GET http://127.0.0.1:${slow.port}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  await pause(50);
  assert.equal(await harness.proxy.drain(), "done");
  assert.match(await pending, /late/);

  const asking = net.connect(harness.port, "127.0.0.1");
  await new Promise((resolve) => asking.once("connect", resolve));
  await pause(20);
  assert.equal(await harness.proxy.drain({ idleMs: 200 }), "idle", "a client that has connected may still send its request");
  asking.destroy();
  await pause(20);

  const { socket } = await connectThrough(harness.port, `127.0.0.1:${echo.port}`);
  assert.equal(await harness.proxy.drain({ idleMs: 200 }), "idle", "an idle keep-alive connection is not worth waiting for");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  assert.equal(await harness.proxy.drain({ stop: stop.signal }), "stopped");
  const chatty = setInterval(() => socket.write("x"), 20);
  assert.equal(await harness.proxy.drain({ idleMs: 200, limitMs: 400 }), "limit", "one that is never quiet is not waited for without end either");
  clearInterval(chatty);
  socket.destroy();

  // The server cuts an upload off before all of it is out: nothing is on its way any more.
  const cutting = await startServer((socket) => socket.once("data", () => socket.resetAndDestroy()));
  await raw(harness.port, `POST http://${cutting.host}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 9\r\n\r\nhalf`);
  assert.equal(await harness.proxy.drain({ idleMs: 1000 }), "done");
  await cutting.close();
  await harness.close();
  await echo.close();
  await slow.close();
});
