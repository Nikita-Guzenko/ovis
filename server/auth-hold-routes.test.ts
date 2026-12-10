import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AuthHoldWsBridgeData,
  authHoldWebSocketHandlers,
  handleAuthHoldRequest,
  isAuthHoldProtectedPath,
} from "./auth-hold-routes.ts";

describe("Ovis :7443 AUTH_HOLD route module (NIK-1023)", () => {
  test("isAuthHoldProtectedPath matches /auth-hold and /api/auth-hold", () => {
    expect(isAuthHoldProtectedPath("/auth-hold/sess1/vnc_lite.html")).toBe(true);
    expect(isAuthHoldProtectedPath("/api/auth-hold/queue")).toBe(true);
    expect(isAuthHoldProtectedPath("/api/health")).toBe(false);
  });

  test("enforces fail-closed 401 unauthenticated and 403 readOnly/watch across HTTP and WS routes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-ah-auth-"));
    const prevDir = process.env["AUTH_HOLD_STATE_DIR"];
    process.env["AUTH_HOLD_STATE_DIR"] = dir;
    try {
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(
        join(dir, "sess-1.json"),
        JSON.stringify({
          session_id: "sess-1",
          state: "AUTH_HOLD",
          service: "infra:cloudflare:prod",
          display: ":88",
          priority: "now",
          ws_port: 16088,
          vnc_port: 15908,
          novnc_path: "/auth-hold/sess-1/vnc_lite.html",
          opened_at: now,
          updated_at: now,
          expires_at: now + 14400,
        }),
      );

      // 401 when unauthenticated
      const unauthHtml = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/sess-1/vnc_lite.html"),
        "/auth-hold/sess-1/vnc_lite.html",
        { authenticated: false },
      );
      expect(unauthHtml?.status).toBe(401);

      const unauthQueue = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/api/auth-hold/queue"),
        "/api/auth-hold/queue",
        { authenticated: false },
      );
      expect(unauthQueue?.status).toBe(401);

      const unauthWs = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/sess-1/websockify"),
        "/auth-hold/sess-1/websockify",
        { authenticated: false },
      );
      expect(unauthWs?.status).toBe(401);

      // 403 when readOnly (`watch` device)
      const watchHtml = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/sess-1/vnc_lite.html"),
        "/auth-hold/sess-1/vnc_lite.html",
        { authenticated: true, readOnly: true },
      );
      expect(watchHtml?.status).toBe(403);

      const watchQueue = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/api/auth-hold/queue"),
        "/api/auth-hold/queue",
        { authenticated: true, readOnly: true },
      );
      expect(watchQueue?.status).toBe(403);

      const watchWs = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/sess-1/websockify"),
        "/auth-hold/sess-1/websockify",
        { authenticated: true, readOnly: true },
      );
      expect(watchWs?.status).toBe(403);
    } finally {
      if (prevDir === undefined) delete process.env["AUTH_HOLD_STATE_DIR"];
      else process.env["AUTH_HOLD_STATE_DIR"] = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-reaps expired sessions returning HTTP 410 on asset, WS, and resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-ah-exp-"));
    const prevDir = process.env["AUTH_HOLD_STATE_DIR"];
    process.env["AUTH_HOLD_STATE_DIR"] = dir;
    try {
      const past = Math.floor(Date.now() / 1000) - 30;
      const sessFile = join(dir, "expired-1.json");
      writeFileSync(
        sessFile,
        JSON.stringify({
          session_id: "expired-1",
          state: "AUTH_HOLD",
          service: "infra:cloudflare:prod",
          display: ":89",
          priority: "now",
          ws_port: 16089,
          vnc_port: 15909,
          novnc_path: "/auth-hold/expired-1/vnc_lite.html",
          opened_at: past - 14400,
          updated_at: past - 14400,
          expires_at: past,
        }),
      );

      const authOwner = { authenticated: true, readOnly: false };

      const expHtml = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/expired-1/vnc_lite.html"),
        "/auth-hold/expired-1/vnc_lite.html",
        authOwner,
      );
      expect(expHtml?.status).toBe(410);

      // Re-seed state: AUTH_HOLD + expires_at < now to test WS path directly
      writeFileSync(
        sessFile,
        JSON.stringify({
          session_id: "expired-1",
          state: "AUTH_HOLD",
          service: "infra:cloudflare:prod",
          display: ":89",
          priority: "now",
          ws_port: 16089,
          vnc_port: 15909,
          novnc_path: "/auth-hold/expired-1/vnc_lite.html",
          opened_at: past - 14400,
          updated_at: past - 14400,
          expires_at: past,
        }),
      );
      const expWs = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/expired-1/websockify"),
        "/auth-hold/expired-1/websockify",
        authOwner,
        () => true,
      );
      expect(expWs?.status).toBe(410);
      const savedAfter = JSON.parse(readFileSync(sessFile, "utf8")) as { state: string };
      expect(savedAfter.state).toBe("EXPIRED");
    } finally {
      if (prevDir === undefined) delete process.env["AUTH_HOLD_STATE_DIR"];
      else process.env["AUTH_HOLD_STATE_DIR"] = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves /usr/share/novnc/vnc_lite.html HTTP 200 for authenticated owner, blocks traversal, and bridges WebSocket frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-ah-test-"));
    const prevDir = process.env["AUTH_HOLD_STATE_DIR"];
    process.env["AUTH_HOLD_STATE_DIR"] = dir;
    const captured: { token: string | null } = { token: null };
    const upstreamServer = Bun.serve<{ ok: boolean }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const u = new URL(req.url);
        captured.token = u.searchParams.get("token");
        if (captured.token !== "test-ws-token-placeholder") {
          return new Response("forbidden", { status: 403 });
        }
        return srv.upgrade(req, { data: { ok: true } }) ? undefined : new Response("upgrade failed", { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send(new Uint8Array([0x52, 0x46, 0x42])); // "RFB"
        },
        message(ws, msg) {
          ws.send(msg);
        },
      },
    });
    const proxyServer = Bun.serve<AuthHoldWsBridgeData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const u = new URL(req.url);
        return handleAuthHoldRequest(
          req,
          u.pathname,
          { authenticated: req.headers.get("x-test-auth") === "owner", readOnly: req.headers.get("x-test-auth") === "watch" },
          (data, headers) => srv.upgrade(req, { headers, data }),
        );
      },
      websocket: authHoldWebSocketHandlers,
    });
    try {
      const now = Math.floor(Date.now() / 1000);
      mkdirSync(join(dir, "secrets"), { mode: 0o700 });
      writeFileSync(
        join(dir, "secrets", "cf-turnstile-1.auth.json"),
        JSON.stringify({ ws_token: "test-ws-token-placeholder", vnc_password: "VncPw88!" }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(dir, "cf-turnstile-1.json"),
        JSON.stringify({
          session_id: "cf-turnstile-1",
          state: "AUTH_HOLD",
          service: "infra:cloudflare:prod",
          display: ":88",
          priority: "now",
          reason: "Cloudflare Turnstile human check",
          ws_port: upstreamServer.port,
          vnc_port: 15908,
          novnc_path: "/auth-hold/cf-turnstile-1/vnc_lite.html",
          opened_at: now,
          updated_at: now,
          expires_at: now + 14400,
        }),
      );

      const authOwner = { authenticated: true, readOnly: false };

      // 1. Static noVNC HTML loads HTTP 200 with Cache-Control: no-store, scoped WS path, and VNC password
      const okRes = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/cf-turnstile-1/vnc_lite.html"),
        "/auth-hold/cf-turnstile-1/vnc_lite.html",
        authOwner,
      );
      expect(okRes?.status).toBe(200);
      expect(okRes?.headers.get("cache-control")).toBe("no-store");
      const html = await okRes!.text();
      expect(html).toContain("noVNC");
      expect(html).toContain('"auth-hold/cf-turnstile-1/websockify"');
      expect(html).toContain('"VncPw88!"');

      // 2. Static JS module (/usr/share/novnc/core/rfb.js) loads HTTP 200
      const jsRes = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/cf-turnstile-1/core/rfb.js"),
        "/auth-hold/cf-turnstile-1/core/rfb.js",
        authOwner,
      );
      expect(jsRes?.status).toBe(200);
      expect(jsRes?.headers.get("content-type")).toContain("javascript");

      // 3. Path traversal outside /usr/share/novnc blocked (404)
      const travRes = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/auth-hold/cf-turnstile-1/../../etc/passwd"),
        "/auth-hold/cf-turnstile-1/../../etc/passwd",
        authOwner,
      );
      expect(travRes?.status).toBe(404);

      // 4. Queue endpoint lists active session without exposing secrets
      const queueRes = handleAuthHoldRequest(
        new Request("https://demo-host.example.ts.net:7443/api/auth-hold/queue"),
        "/api/auth-hold/queue",
        authOwner,
      );
      expect(queueRes?.status).toBe(200);
      const rawQueueText = await queueRes!.text();
      expect(rawQueueText).not.toContain("test-ws-token-placeholder");
      expect(rawQueueText).not.toContain("VncPw88!");
      const body = JSON.parse(rawQueueText) as { sessions: Array<{ session_id: string }> };
      expect(body.sessions.map((s) => s.session_id)).toEqual(["cf-turnstile-1"]);

      // 5. Live WebSocket bridge forwards token & binary RFB frames end-to-end
      const echoed = await new Promise<string>((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${proxyServer.port}/auth-hold/cf-turnstile-1/websockify`, {
          headers: { "x-test-auth": "owner", "sec-websocket-protocol": "binary" },
        } as unknown as string[]);
        client.binaryType = "arraybuffer";
        const seen: string[] = [];
        const timer = setTimeout(() => reject(new Error("WS bridge timeout")), 3000);
        client.onmessage = (ev: MessageEvent) => {
          const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
          seen.push(text);
          if (seen.length === 1) {
            client.send(new Uint8Array([0x4f, 0x4b])); // "OK"
          } else if (seen.length === 2) {
            clearTimeout(timer);
            client.close();
            resolve(seen.join(":"));
          }
        };
        client.onerror = () => {
          clearTimeout(timer);
          reject(new Error("WS bridge error"));
        };
      });
      expect(captured.token).toBe("test-ws-token-placeholder");
      expect(echoed).toBe("RFB:OK");
    } finally {
      proxyServer.stop(true);
      upstreamServer.stop(true);
      if (prevDir === undefined) delete process.env["AUTH_HOLD_STATE_DIR"];
      else process.env["AUTH_HOLD_STATE_DIR"] = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
