import { type Socket, createSocket } from "node:dgram";
import { type Server, createServer } from "node:net";

/**
 * Runs behind the fence on Linux (see fence-linux.ts). A socket belongs to the
 * network it was opened in, so this helper opens those that earwig needs there
 * and hands them over. Then it only waits: the fence lasts as long as it does.
 */
const tell = (message: object, handle?: Server | Socket) => new Promise<void>((resolve) => process.send?.(message, handle, {}, () => resolve()));

process.on("message", () => {}); // Whoever listens for messages goes on running.
process.on("disconnect", () => process.exit());

if (process.argv.includes("proxy")) {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  await tell({ pid: process.pid }, server);
  // earwig has its own hold on the socket now. Two that accept would share the connections.
  await new Promise((resolve) => server.close(resolve));
}

const names = createSocket("udp4");
const bound = await new Promise<boolean>((resolve) => {
  names.once("error", () => resolve(false)).bind(53, "127.0.0.1", () => resolve(true));
});
if (bound) {
  await tell({}, names);
  names.close();
}
await tell({ ready: true });
