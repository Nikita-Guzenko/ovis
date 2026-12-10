import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createSocketServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEVICE_COOKIE, requiresAuth } from "./auth.ts";
import { socketAddress } from "./herdr/client.ts";
import { createServer } from "./index.ts";

describe("Ovis createServer /auth-hold/ & /api/auth-hold/ wiring (NIK-1023)", () => {
  test("requiresAuth gates /auth-hold and /api/auth-hold paths", () => {
    expect(requiresAuth("/auth-hold")).toBe(true);
    expect(requiresAuth("/auth-hold/sess-1/vnc_lite.html")).toBe(true);
    expect(requiresAuth("/auth-hold/sess-1/websockify")).toBe(true);
    expect(requiresAuth("/api/auth-hold/queue")).toBe(true);
    expect(requiresAuth("/api/auth-hold/sess-1/resume")).toBe(true);
    expect(requiresAuth("/api/health")).toBe(false);
  });

  test("enforces 401 unauth, 403 watch device, 403 cross-origin WS, 410 expired, and 200 owner HTTP + WS through createServer", async () => {
    const root = mkdtempSync(join(tmpdir(), "ovis-ah-srv-"));
    const stateDir = join(root, "state");
    const ahDir = join(root, "auth-hold");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(ahDir, "secrets"), { recursive: true, mode: 0o700 });

    const ownerToken = "ovis-owner-token-nik1023-test";
    const watchToken = "ovis-watch-device-token-nik1023";
    const watchHash = createHash("sha256").update(watchToken).digest("hex");
    writeFileSync(
      join(stateDir, "devices.json"),
      JSON.stringify({
        gate_closed_at: new Date().toISOString(),
        devices: [
          {
            id: "dev-watch-1",
            label: "Watch Tablet",
            role: "watch",
            token_hash: watchHash,
            created_at: new Date().toISOString(),
            last_seen_at: new Date().toISOString(),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const sockPath = join(root, "herdr.sock");
    const sockets = new Set<Socket>();
    const daemon = createSocketServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      let input = "";
      socket.on("data", (chunk) => {
        input += chunk.toString();
        if (!input.includes("\n")) return;
        const { id, method } = JSON.parse(input.split("\n")[0]!) as { id: string; method: string };
        input = "";
        if (method === "events.subscribe") return;
        const result =
          method === "session.snapshot"
            ? { snapshot: { panes: [], agents: [], workspaces: [], tabs: [], layouts: [] } }
            : {};
        socket.end(JSON.stringify({ id, result }) + "\n");
      });
    });

    const captured: { token: string | null } = { token: null };
    const upstreamVncWs = Bun.serve<{ ok: boolean }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        captured.token = new URL(req.url).searchParams.get("token");
        if (captured.token !== "per_sess_ws_tok_77") {
          return new Response("forbidden", { status: 403 });
        }
        return srv.upgrade(req, { data: { ok: true } }) ? undefined : new Response("upgrade failed", { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send(new Uint8Array([0x52, 0x46, 0x42, 0x38])); // "RFB8"
        },
        message(ws, msg) {
          ws.send(msg);
        },
      },
    });

    const prevSocket = process.env["HERDR_SOCKET"];
    const prevAhDir = process.env["AUTH_HOLD_STATE_DIR"];
    let app: ReturnType<typeof createServer> | undefined;

    try {
      await new Promise<void>((resolve, reject) => {
        daemon.once("error", reject);
        daemon.listen(socketAddress(sockPath), resolve);
      });
      process.env["HERDR_SOCKET"] = sockPath;
      process.env["AUTH_HOLD_STATE_DIR"] = ahDir;

      const now = Math.floor(Date.now() / 1000);
      writeFileSync(
        join(ahDir, "secrets", "live-1.auth.json"),
        JSON.stringify({ ws_token: "per_sess_ws_tok_77", vnc_password: "VncLogin99!" }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(ahDir, "live-1.json"),
        JSON.stringify({
          session_id: "live-1",
          state: "AUTH_HOLD",
          service: "infra:cloudflare:prod",
          display: ":88",
          priority: "now",
          ws_port: upstreamVncWs.port,
          vnc_port: 15988,
          novnc_path: "/auth-hold/live-1/vnc_lite.html",
          opened_at: now,
          updated_at: now,
          expires_at: now + 14400,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(ahDir, "expired-1.json"),
        JSON.stringify({
          session_id: "expired-1",
          state: "AUTH_HOLD",
          service: "infra:cloudflare:prod",
          display: ":89",
          priority: "now",
          ws_port: upstreamVncWs.port,
          vnc_port: 15989,
          novnc_path: "/auth-hold/expired-1/vnc_lite.html",
          opened_at: now - 15000,
          updated_at: now - 15000,
          expires_at: now - 30,
        }),
        { mode: 0o600 },
      );

      app = createServer({
        port: 0,
        hostname: "127.0.0.1",
        token: ownerToken,
        stateDir,
        machines: false,
        herdrProfiles: async () => [],
        registerBridge: false,
        tailscaleOwner: null,
        sidecar: false,
        terminalAttach: false,
      });

      const base = `http://127.0.0.1:${app.port}`;
      const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
      const watchHeaders = { cookie: `${DEVICE_COOKIE}=${watchToken}` };

      // 1. Unauthenticated requests -> 401
      expect((await fetch(`${base}/auth-hold/live-1/vnc_lite.html`)).status).toBe(401);
      expect((await fetch(`${base}/api/auth-hold/queue`)).status).toBe(401);
      expect((await fetch(`${base}/auth-hold/live-1/websockify`)).status).toBe(401);

      // 2. Paired watch (readOnly) device -> 403
      expect((await fetch(`${base}/auth-hold/live-1/vnc_lite.html`, { headers: watchHeaders })).status).toBe(403);
      expect((await fetch(`${base}/api/auth-hold/queue`, { headers: watchHeaders })).status).toBe(403);
      expect((await fetch(`${base}/auth-hold/live-1/websockify`, { headers: watchHeaders })).status).toBe(403);

      // 3. Unknown session -> 404, Expired session -> 410
      expect((await fetch(`${base}/auth-hold/missing-sess/vnc_lite.html`, { headers: ownerHeaders })).status).toBe(404);
      expect((await fetch(`${base}/auth-hold/expired-1/vnc_lite.html`, { headers: ownerHeaders })).status).toBe(410);

      // 4. Cross-origin WebSocket attempt -> 403
      expect(
        (
          await fetch(`${base}/auth-hold/live-1/websockify`, {
            headers: { ...ownerHeaders, origin: "https://evil.invalid" },
          })
        ).status,
      ).toBe(403);

      // 5. Authenticated owner -> 200 noVNC HTML + 200 queue + 200 executive-state
      const htmlRes = await fetch(`${base}/auth-hold/live-1/vnc_lite.html`, { headers: ownerHeaders });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("cache-control")).toBe("no-store");
      const html = await htmlRes.text();
      expect(html).toContain("noVNC");
      expect(html).toContain('"auth-hold/live-1/websockify"');
      expect(html).toContain('"VncLogin99!"');

      const execRes = await fetch(`${base}/api/executive-state`, { headers: ownerHeaders });
      expect(execRes.status).toBe(200);

      // 6. Authenticated owner WebSocket upgrade bridges binary RFB bytes end-to-end
      const bridged = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${app!.port}/auth-hold/live-1/websockify`, {
          headers: { ...ownerHeaders, origin: base, "sec-websocket-protocol": "binary" },
        } as unknown as string[]);
        ws.binaryType = "arraybuffer";
        const parts: string[] = [];
        const timer = setTimeout(() => reject(new Error("Ovis WS bridge timed out")), 3000);
        ws.onmessage = (ev: MessageEvent) => {
          const chunk = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
          parts.push(chunk);
          if (parts.length === 1) {
            ws.send(new Uint8Array([0x50, 0x4f, 0x4e, 0x47])); // "PONG"
          } else if (parts.length === 2) {
            clearTimeout(timer);
            ws.close();
            resolve(parts.join("|"));
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("Ovis WS bridge failed"));
        };
      });
      expect(captured.token).toBe("per_sess_ws_tok_77");
      expect(bridged).toBe("RFB8|PONG");
    } finally {
      app?.stop();
      upstreamVncWs.stop(true);
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      if (prevSocket === undefined) delete process.env["HERDR_SOCKET"];
      else process.env["HERDR_SOCKET"] = prevSocket;
      if (prevAhDir === undefined) delete process.env["AUTH_HOLD_STATE_DIR"];
      else process.env["AUTH_HOLD_STATE_DIR"] = prevAhDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
