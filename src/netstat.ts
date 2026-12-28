import { canonicalHost } from "./host.js";

/** Reading `netstat` on macOS, which names the process behind every TCP connection in a couple of milliseconds. */

/** What a socket was created as. An IPv6 socket can carry an IPv4 connection. */
export type SocketFamily = 4 | 6;

export interface RemoteSocket {
  pid: number;
  family?: SocketFamily;
  /** The system's own name for this socket: an inode on Linux, a kernel address on macOS. */
  id?: string;
  /** This machine's end of the connection. */
  local: string;
  localPort: number;
  remote: string;
  port: number;
}

/** The states of a TCP connection that was made and is, or was until just now, in use. */
export const CONNECTED = new Set(["ESTABLISHED", "CLOSE_WAIT", "FIN_WAIT_1", "FIN_WAIT_2", "CLOSING", "LAST_ACK", "TIME_WAIT"]);

/** Splits `1.2.3.4:443`, `[2606:4700::1111]:443` or `*:8080` into address and port. */
export function splitEndpoint(endpoint: string): { address: string | undefined; port: number } | undefined {
  const colon = endpoint.lastIndexOf(":");
  if (colon <= 0) return undefined;
  const portText = endpoint.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portText)) return undefined;
  const port = Number(portText);
  if (port < 1 || port > 65535) return undefined;
  // One spelling per address, so `[::ffff:1.2.3.4]` and `1.2.3.4` are the same.
  return { address: canonicalHost(endpoint.slice(0, colon)), port };
}

/** `SOF1_INBOUND` in the macOS kernel: accepted by a listener, not made. */
const ACCEPTED = 0x01000000;
/** The process is `pid epid` on macOS 15 and earlier, later `name:pid`, where the name may have spaces in it. */
const NETSTAT_ROW =
  /^tcp(4|6|46)\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+([A-Z][A-Z_0-9]+)\s+\d+\s+\d+\s+\d+\s+\d+\s+(?:(\d+)\s+\d+|.*:(\d+))\s+[0-9a-f]{5}\s+[0-9a-f]{8}\s+([0-9a-f]{16})\s+[0-9a-f]{8}\s+([0-9a-f]{8})\s/;

/**
 * The connections in `netstat -anvl -p tcp` on macOS that were made, not
 * accepted, closed ones included for as long as the system lists them. Undefined
 * when the output lacks the columns this needs, as it does before macOS 13.
 */
export function parseNetstatSockets(output: string): RemoteSocket[] | undefined {
  // A sandbox can leave the output empty. Without its heading that is not a list with nothing in it.
  if (!/^Proto .*\bgencnt\b.*\bflags1\b/m.test(output)) return undefined;
  const sockets: RemoteSocket[] = [];
  let understood = 0;
  let rows = 0;
  for (const line of output.split("\n")) {
    if (!line.startsWith("tcp")) continue;
    rows += 1;
    const match = NETSTAT_ROW.exec(line);
    if (!match) continue;
    understood += 1;
    const [, kind, localText = "", remoteText = "", state = "", pid, namedPid, id = "", flags = ""] = match;
    if (!CONNECTED.has(state) || parseInt(flags, 16) & ACCEPTED) continue;
    const local = splitNetstatEndpoint(localText);
    const remote = splitNetstatEndpoint(remoteText);
    if (!local || !remote) continue;
    sockets.push({ pid: Number(pid ?? namedPid), family: kind === "4" ? 4 : 6, id, local: local.address, localPort: local.port, remote: remote.address, port: remote.port });
  }
  // A row that does not fit is skipped (an address too long for its column is
  // cut off), but when none fits, the format is not one that is known here.
  return rows > 0 && understood === 0 ? undefined : sockets;
}

/** Splits `1.2.3.4.443` or `fe80::1%en0.443` into address and port. */
function splitNetstatEndpoint(endpoint: string): { address: string; port: number } | undefined {
  const match = /^([^%]+)(?:%.*)?\.(\d{1,5})$/.exec(endpoint);
  if (!match) return undefined;
  const parts = splitEndpoint(match[1]?.includes(":") ? `[${match[1]}]:${match[2]}` : `${match[1]}:${match[2]}`);
  return parts?.address ? { address: parts.address, port: parts.port } : undefined;
}
