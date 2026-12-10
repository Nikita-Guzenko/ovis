/**
 * Local clients on a PC that other local users share (NIK-817, 2 Dec 2026).
 *
 * `server/access.ts` lets in a plain connection from 127.0.0.1 because it comes from "this PC",
 * and believes the Tailscale-User-Login header of a forwarded one because `tailscale serve` strips
 * a visitor's copy. Both hold only while every local process is the owner's. On a PC where another
 * Unix user runs untrusted code (an agent account that reads chat text), that user can connect to
 * 127.0.0.1 too: it was let in as "local" with full drive, and with two forged headers
 * (`Tailscale-User-Login: <owner>`, `X-Forwarded-For: 100.64.0.1`) as the owner's own login.
 *
 * An `api-token` file in the state dir declares such a PC. Then:
 * - a plain local client drives only with `Authorization: Bearer <that token>`; the file is the
 *   owner's (the state dir is 0700), so another user cannot read it;
 * - the Tailscale identity headers count only from a connection the kernel says belongs to
 *   tailscaled's user (root), read from /proc/net/tcp; Linux only, elsewhere nobody is trusted;
 * - and never for a request tailscaled forwards from this PC itself (X-Forwarded-For is one of
 *   this machine's addresses): tailscaled names the node's owner for every local user alike.
 *   Never put a raw `tailscale serve --tcp` forward in front of this port: its connections are
 *   tailscaled's too, and carry whatever headers the tailnet client wrote.
 * Without the file nothing changes. Create it with
 *   (umask 077; openssl rand -hex 32 > ~/.config/ovis/api-token)
 * and restart the server; the server reads it once, at start.
 */
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { isLoopbackAddress } from "./access.ts";

export const LOCAL_TOKEN_FILE = "api-token";
/** tailscaled runs as root on Linux; only that user's connections may state a Tailscale login */
export const TAILSCALED_UID = 0;
/** a token shorter than this is a mistake, and treated as no usable token: local clients are refused */
const LOCAL_TOKEN_MIN_LENGTH = 32;

/**
 * The local API token: null when this PC declares no other local users (no file), else the token.
 * A file that exists but cannot be read, or holds a short token, gives "": the gate is on and no
 * bearer matches it, so a broken file closes local access instead of opening it.
 */
export function readLocalToken(stateDir: string): string | null {
  const path = join(stateDir, LOCAL_TOKEN_FILE);
  try {
    const token = readFileSync(path, "utf8").trim();
    if (token.length >= LOCAL_TOKEN_MIN_LENGTH) return token;
    console.error(`${path} holds fewer than ${LOCAL_TOKEN_MIN_LENGTH} characters: local clients are refused. Write a new one: (umask 077; openssl rand -hex 32 > ${path}), then restart.`);
  } catch (error) {
    // only a file that is not there means no gate: a stat or permission error must not open it
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.error(`cannot read ${path} (${error instanceof Error ? error.message : String(error)}): local clients are refused. Fix its owner and mode (0600), then restart.`);
  }
  return "";
}

/** One of this machine's own interface addresses ("100.64.0.10", "fd7a:…"), as X-Forwarded-For writes it. */
export function isThisMachine(address: string, interfaces: () => ReturnType<typeof networkInterfaces> = networkInterfaces): boolean {
  const wanted = address.trim().toLowerCase().replace(/^::ffff:(?=\d)/, "");
  // any 127.x source is this machine too, though only 127.0.0.1 is an interface address
  if (isLoopbackAddress(wanted)) return true;
  return Object.values(interfaces()).some((list) => list?.some((entry) => entry.address.toLowerCase().replace(/%.*$/, "") === wanted) ?? false);
}

/** "0100007F" (/proc/net/tcp, little-endian per 32-bit word) to "127.0.0.1"; 32 hex digits to "::1" or a mapped IPv4. */
function procAddress(hex: string): string | null {
  const words = hex.match(/.{8}/g);
  if (words === null || (hex.length !== 8 && hex.length !== 32)) return null;
  const bytes = words.flatMap((word) => [6, 4, 2, 0].map((at) => Number.parseInt(word.slice(at, at + 2), 16)));
  if (bytes.length === 4) return bytes.join(".");
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12).join(".");
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return "::1";
  return null;
}

/** Bun names an IPv4 peer of a dual-stack socket "::ffff:127.0.0.1"; /proc lists the client's own socket as IPv4. */
function plainAddress(address: string): string {
  return address.toLowerCase().replace(/^::ffff:(?=\d)/, "");
}

/**
 * The Unix user that owns the client end of a loopback TCP connection to this server, or null when
 * the kernel does not show it (not Linux, the connection already closed). The client's socket is
 * the one ESTABLISHED line whose local end is the peer's address and port and whose remote end is a
 * loopback address on the server's port. Only ESTABLISHED: the kernel shows uid 0 for a socket its
 * process already closed (FIN_WAIT, TIME_WAIT), so "send the request, then close" would read as
 * root (security review, 2 Dec 2026). Two matches, or none, give null.
 */
export function loopbackPeerUid(address: string, port: number, serverPort: number, read: (path: string) => string = (path) => readFileSync(path, "utf8")): number | null {
  const peer = plainAddress(address);
  const uids: number[] = [];
  for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let table: string;
    try { table = read(path); } catch { continue; }
    for (const line of table.split("\n").slice(1)) {
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid ...; st 01 = ESTABLISHED
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8 || fields[3] !== "01") continue;
      const [local, remote] = [fields[1]!.split(":"), fields[2]!.split(":")];
      if (local.length !== 2 || remote.length !== 2) continue;
      if (Number.parseInt(local[1]!, 16) !== port || Number.parseInt(remote[1]!, 16) !== serverPort) continue;
      const remoteAddress = procAddress(remote[0]!);
      if (procAddress(local[0]!) !== peer || remoteAddress === null || !isLoopbackAddress(remoteAddress)) continue;
      const uid = Number(fields[7]);
      if (!Number.isInteger(uid)) return null;
      uids.push(uid);
    }
  }
  return uids.length === 1 ? uids[0]! : null;
}

/**
 * May this request's Tailscale identity headers be believed on a PC other local users share? Only
 * from tailscaled's own loopback connection, and not when tailscaled forwarded it from this PC.
 */
export function tailscaleIdentityTrusted(
  peer: { address: string; port: number },
  serverPort: number,
  forwardedFor: string | null,
  deps: { peerUid?: (address: string, port: number, serverPort: number) => number | null; thisMachine?: (address: string) => boolean } = {},
): boolean {
  if (forwardedFor !== null && (deps.thisMachine ?? isThisMachine)(forwardedFor)) return false;
  return (deps.peerUid ?? loopbackPeerUid)(peer.address, peer.port, serverPort) === TAILSCALED_UID;
}

/**
 * The Unix users that listen on `port` where a connection to 127.0.0.1 or ::1 can land (a loopback
 * or wildcard address). A local client checks they are all its own before it sends the local token,
 * so a program another user started on the port while the server was down does not receive it.
 */
export function loopbackListenerUids(port: number, read: (path: string) => string = (path) => readFileSync(path, "utf8")): number[] {
  const uids: number[] = [];
  for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let table: string;
    try { table = read(path); } catch { continue; }
    for (const line of table.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      // st 0A = LISTEN
      if (fields.length < 8 || fields[3] !== "0A") continue;
      const local = fields[1]!.split(":");
      if (local.length !== 2 || Number.parseInt(local[1]!, 16) !== port) continue;
      const address = /^0+$/.test(local[0]!) ? "any" : procAddress(local[0]!);
      if (address === "any" || (address !== null && isLoopbackAddress(address))) uids.push(Number(fields[7]));
    }
  }
  return uids;
}
