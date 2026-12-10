import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import type { HealthAuth } from "../shared/protocol.ts";

/**
 * A PC other local users share (NIK-817): an `api-token` file in the state dir. These requests come
 * from this test process, a real loopback client whose Unix user is not root, so the kernel lookup
 * the server makes is the real one: the test stands in for the other local user.
 */
describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("a shared PC's local API token", () => {
  const OWNER = "owner@example.com";
  const TOKEN = "f".repeat(64);
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-local-token-"));
  let server: { port: number; stop: () => void };
  let asTailscaled: { port: number; stop: () => void };
  const tailscaledState = mkdtempSync(join(tmpdir(), "ovis-local-token-ts-"));
  beforeAll(() => {
    writeFileSync(join(stateDir, "api-token"), `${TOKEN}\n`, { mode: 0o600 });
    // the file, read at start, is what turns the gate on
    server = createServer({ port: 0, stateDir, tailscaleOwner: OWNER });
    // the same, with the kernel's answer replaced by root's: what tailscale serve's connections get
    asTailscaled = createServer({ port: 0, stateDir: tailscaledState, tailscaleOwner: OWNER, localToken: TOKEN, peerUid: () => 0 });
  });
  afterAll(() => {
    server?.stop();
    asTailscaled?.stop();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(tailscaledState, { recursive: true, force: true });
  });
  const auth = async (port: number, headers: Record<string, string> = {}) => ((await (await fetch(`http://127.0.0.1:${port}/api/health?scope=bridge`, { headers })).json()) as { auth: HealthAuth }).auth;
  const forged = { "tailscale-user-login": OWNER, "x-forwarded-for": "100.64.0.9" };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const input = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${server.port}/api/pane/keys`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ pane_id: "none", keys: ["Enter"] }) });

  it("regression: a local client without the token reads and drives nothing", async () => {
    expect(await auth(server.port)).toMatchObject({ authenticated: false, reason: "token_required" });
    expect((await fetch(`http://127.0.0.1:${server.port}/api/machines`)).status).toBe(401);
    expect((await input({})).status).toBe(401);
    expect((await input(bearer("0".repeat(64)))).status).toBe(401);
    // health stays open: the recovery timer and the plugin ask it
    expect((await fetch(`http://127.0.0.1:${server.port}/api/health`)).status).toBe(200);
  });

  it("regression: forged Tailscale headers from a local user that is not tailscaled are not the owner", async () => {
    expect(await auth(server.port, forged)).toMatchObject({ authenticated: false, reason: "pairing_required" });
    expect((await input(forged)).status).toBe(401);
    expect((await input({ ...forged, ...bearer(TOKEN) })).status).toBe(401);
  });

  it("regression: a forged request whose client closes at once gets nothing", async () => {
    // closed before the server asks, its client has no address (not loopback, so once "open" while no device
    // was paired), and the kernel shows uid 0 for its client end (security review, 2 Dec 2026)
    const prefs = async () => ((await (await fetch(`http://127.0.0.1:${server.port}/api/preferences`, { headers: bearer(TOKEN) })).json()) as { revision: number }).revision;
    const before = await prefs();
    const body = JSON.stringify({ settings: {}, pins: ["regression:closed"] });
    const raw = [`PUT /api/preferences HTTP/1.1`, `host: 127.0.0.1:${server.port}`, `tailscale-user-login: ${OWNER}`, "x-forwarded-for: 100.64.0.9",
      "content-type: application/json", `content-length: ${body.length}`, "connection: close", "", body].join("\r\n");
    for (let attempt = 0; attempt < 5; attempt++) {
      const socket = await Bun.connect({ hostname: "127.0.0.1", port: server.port, socket: { data() {}, error() {} } });
      // the server runs in this process: it reads the request only after this synchronous write and close,
      // so the kernel already shows the client end as closed when the server asks whose it is
      expect(socket.write(raw)).toBe(raw.length);
      socket.terminate();
    }
    // later requests on fresh connections: by then the server has handled the closed ones
    for (let check = 0; check < 20; check++) expect(await prefs()).toBe(before);
  });

  it("control: the token drives", async () => {
    expect(await auth(server.port, bearer(TOKEN))).toMatchObject({ authenticated: true, via: "local", role: "drive" });
    expect((await fetch(`http://127.0.0.1:${server.port}/api/machines`, { headers: bearer(TOKEN) })).status).toBe(200);
    // past the gate: the route itself answers (no such pane), not the access check
    expect((await input(bearer(TOKEN))).status).not.toBe(401);
  });

  it("control: tailscaled's connections still state the owner, and nobody else", async () => {
    expect(await auth(asTailscaled.port, forged)).toMatchObject({ authenticated: true, via: "tailscale", role: "drive" });
    expect(await auth(asTailscaled.port, { ...forged, "tailscale-user-login": "someone@example.com" })).toMatchObject({ authenticated: false, reason: "other_user" });
    // a plain local request on that server still needs the token
    expect(await auth(asTailscaled.port)).toMatchObject({ authenticated: false, reason: "token_required" });
  });
});
