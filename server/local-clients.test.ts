import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { isThisMachine, loopbackListenerUids, loopbackPeerUid, readLocalToken, tailscaleIdentityTrusted } from "./local-clients.ts";

describe("readLocalToken", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovis-local-token-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("is null with no file: the PC declares no other local users", () => {
    expect(readLocalToken(dir)).toBeNull();
  });

  it("reads the token, without its line end", () => {
    writeFileSync(join(dir, "api-token"), `${"a".repeat(64)}\n`);
    expect(readLocalToken(dir)).toBe("a".repeat(64));
  });

  it("regression: a short or unreadable file closes local access instead of opening it", () => {
    writeFileSync(join(dir, "api-token"), "short\n");
    expect(readLocalToken(dir)).toBe("");
    if (process.getuid?.() === 0) return; // root reads a 000 file
    writeFileSync(join(dir, "api-token"), "b".repeat(64));
    chmodSync(join(dir, "api-token"), 0o000);
    expect(readLocalToken(dir)).toBe("");
    chmodSync(join(dir, "api-token"), 0o600);
  });
});

describe("loopbackPeerUid", () => {
  it.skipIf(process.platform !== "linux")("names the Unix user of a real loopback client, from the kernel", async () => {
    let seen: { address: string; port: number } | null = null;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request, s) { seen = s.requestIP(request); return new Response("ok"); } });
    try {
      // keep-alive holds the client socket open while the table is read
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      await response.text();
      expect(seen).not.toBeNull();
      const peer = seen!;
      expect(loopbackPeerUid(peer.address, peer.port, server.port!)).toBe(process.getuid!());
      // a port nobody holds names no one
      expect(loopbackPeerUid(peer.address, peer.port, server.port! === 1 ? 2 : 1)).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  it("reads IPv4, IPv6 loopback and IPv4-mapped lines, and the client end only", () => {
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const tcp = header
      // the server's own accepted end: local port 7317, uid 1000
      + "   0: 0100007F:1C95 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 1 1\n"
      // tailscaled's client end, 127.0.0.1:54321 -> 127.0.0.1:7317
      + "   1: 0100007F:D431 0100007F:1C95 01 00000000:00000000 00:00000000 00000000     0        0 2 1\n"
      // the same client port to another server port
      + "   2: 0100007F:D432 0100007F:0050 01 00000000:00000000 00:00000000 00000000  1001        0 3 1\n";
    const tcp6 = header
      + "   0: 00000000000000000000000001000000:D433 00000000000000000000000001000000:1C95 01 00000000:00000000 00:00000000 00000000  1002        0 4 1\n"
      + "   1: 0000000000000000FFFF00000100007F:D434 0000000000000000FFFF00000100007F:1C95 01 00000000:00000000 00:00000000 00000000  1003        0 5 1\n";
    const read = (path: string) => (path.endsWith("tcp6") ? tcp6 : tcp);
    expect(loopbackPeerUid("127.0.0.1", 54321, 7317, read)).toBe(0);
    expect(loopbackPeerUid("::ffff:127.0.0.1", 54321, 7317, read)).toBe(0);
    expect(loopbackPeerUid("127.0.0.2", 54321, 7317, read)).toBeNull();
    expect(loopbackPeerUid("127.0.0.1", 54322, 7317, read)).toBeNull();
    expect(loopbackPeerUid("::1", 0xd433, 7317, read)).toBe(1002);
    expect(loopbackPeerUid("::ffff:127.0.0.1", 0xd434, 7317, read)).toBe(1003);
    expect(loopbackPeerUid("127.0.0.1", 54321, 7317, () => { throw new Error("no /proc"); })).toBeNull();
  });

  it("regression: a client end its process already closed reads as nobody, not as root", () => {
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const row = (state: string, uid: number, remote = "0100007F:1C95") => `   0: 0100007F:D431 ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1\n`;
    const only = (table: string) => (path: string) => (path.endsWith("tcp6") ? header : header + table);
    // FIN_WAIT1, FIN_WAIT2, TIME_WAIT: the kernel shows uid 0 once the socket has no process
    for (const state of ["04", "05", "06"]) expect(loopbackPeerUid("127.0.0.1", 54321, 7317, only(row(state, 0)))).toBeNull();
    // the same client port to the redirect on the tailnet address, port 7317 too
    expect(loopbackPeerUid("127.0.0.1", 54321, 7317, only(row("01", 0, "798C4764:1C95")))).toBeNull();
    // two live matches are not one answer
    expect(loopbackPeerUid("127.0.0.1", 54321, 7317, only(row("01", 0) + row("01", 1001)))).toBeNull();
    expect(loopbackPeerUid("127.0.0.1", 54321, 7317, only(row("01", 0) + row("06", 1001)))).toBe(0);
  });
});

describe("tailscaleIdentityTrusted", () => {
  const peer = { address: "127.0.0.1", port: 54321 };
  it("believes tailscaled's own connection forwarded from another device", () => {
    expect(tailscaleIdentityTrusted(peer, 7317, "100.64.0.9", { peerUid: () => 0, thisMachine: () => false })).toBe(true);
  });
  it("regression: not another local user's connection, nor tailscaled's forward of a request from this PC", () => {
    expect(tailscaleIdentityTrusted(peer, 7317, "100.64.0.9", { peerUid: () => 1001, thisMachine: () => false })).toBe(false);
    expect(tailscaleIdentityTrusted(peer, 7317, "100.64.0.9", { peerUid: () => null, thisMachine: () => false })).toBe(false);
    expect(tailscaleIdentityTrusted(peer, 7317, "100.64.0.10", { peerUid: () => 0, thisMachine: (a) => a === "100.64.0.10" })).toBe(false);
  });
  it("knows this machine's own addresses", () => {
    const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).map((entry) => entry.address);
    expect(own.length).toBeGreaterThan(0);
    for (const address of own) expect(isThisMachine(address.replace(/%.*$/, ""))).toBe(true);
    expect(isThisMachine("127.0.0.5")).toBe(true);
    expect(isThisMachine("203.0.113.77")).toBe(false);
  });
});

describe("loopbackListenerUids", () => {
  it.skipIf(process.platform !== "linux")("names the owner of a real loopback listener, from the kernel", () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    try {
      expect(loopbackListenerUids(server.port!)).toEqual([process.getuid!()]);
    } finally {
      server.stop(true);
    }
  });
  it("counts loopback and wildcard listeners, not other addresses or connections", () => {
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const tcp = header
      + "   0: 0100007F:1C95 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 1 1\n"
      + "   1: 00000000:1C95 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001 0 2 1\n"
      + "   2: 798C4764:1C95 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 3 1\n"
      + "   3: 0100007F:1C95 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1002 0 4 1\n";
    expect(loopbackListenerUids(7317, (path) => (path.endsWith("tcp6") ? header : tcp))).toEqual([1000, 1001]);
  });
});
