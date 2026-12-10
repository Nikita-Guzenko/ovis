/**
 * Self-contained Ovis `:7443` authenticated `AUTH_HOLD` noVNC static & WebSocket proxy module (`NIK-1023`).
 *
 * Security invariants:
 *   - Fail-closed `auth` contract: requires `{ authenticated: true, readOnly?: false }` (`401` on `!authenticated`, `403` on `readOnly`).
 *   - Enforces `now >= expires_at` -> auto-reap & `410` on every HTTP asset, WS upgrade, active WS timer, and `resume` call.
 *   - Bridges authenticated WebSocket upgrades to loopback `ws://127.0.0.1:<ws_port>/websockify?token=<per_session_secret>`
 *     and injects per-session `-rfbauth` VNC password + scoped WS path only into `Cache-Control: no-store` `vnc_lite.html` responses.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, sep } from "node:path";

export interface AuthHoldSessionRecord {
  session_id: string;
  state: "RUNNING" | "AUTH_HOLD" | "HUMAN_ACTIVE" | "RESUMED" | "EXPIRED";
  service: string;
  display: string;
  priority: "now" | "batch";
  reason?: string;
  blocked_url?: string;
  vnc_port: number | null;
  ws_port: number | null;
  novnc_path: string | null;
  opened_at?: number;
  updated_at: number;
  expires_at: number;
}

export interface AuthHoldAccessContext {
  authenticated: boolean;
  readOnly?: boolean;
}

export interface AuthHoldWsBridgeData {
  kind: "auth-hold-ws";
  sessionId: string;
  targetWsPort: number;
  wsToken?: string;
  expiresAtSec?: number;
  upstream?: WebSocket;
  pending?: Array<string | ArrayBuffer>;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface SessionSecretRecord {
  ws_token?: string;
  vnc_password?: string;
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PENDING_WS_FRAMES = 32;
const MAX_TTL_MS = 14_400_000;

function novncDir(): string {
  return process.env["AUTH_HOLD_NOVNC_DIR"] || "/usr/share/novnc";
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function authHoldStateDir(): string {
  return process.env["AUTH_HOLD_STATE_DIR"] || join(homedir(), ".local", "state", "auth-hold");
}

export function isAuthHoldProtectedPath(pathname: string): boolean {
  return (
    pathname === "/auth-hold" ||
    pathname.startsWith("/auth-hold/") ||
    pathname === "/api/auth-hold" ||
    pathname.startsWith("/api/auth-hold/")
  );
}

export function authHoldRouteTemplate(pathname: string): string {
  if (pathname === "/api/auth-hold/queue") return "/api/auth-hold/queue";
  if (/^\/api\/auth-hold\/[A-Za-z0-9._-]+\/resume$/.test(pathname)) return "/api/auth-hold/:session_id/resume";
  if (/^\/auth-hold\/[A-Za-z0-9._-]+\/websockify$/.test(pathname)) return "/auth-hold/:session_id/websockify";
  if (/^\/auth-hold\/[A-Za-z0-9._-]+\/.+$/.test(pathname)) return "/auth-hold/:session_id/:asset";
  return "unmatched";
}

function loadSession(sessionId: string): AuthHoldSessionRecord | null {
  if (!SESSION_ID_RE.test(sessionId) || sessionId.includes("..")) return null;
  const file = join(authHoldStateDir(), `${sessionId}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as AuthHoldSessionRecord;
  } catch {
    return null;
  }
}

function loadSessionSecret(sessionId: string): SessionSecretRecord | null {
  if (!SESSION_ID_RE.test(sessionId) || sessionId.includes("..")) return null;
  const file = join(authHoldStateDir(), "secrets", `${sessionId}.auth.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SessionSecretRecord;
  } catch {
    return null;
  }
}

function isRecordExpired(rec: AuthHoldSessionRecord, nowSec = Date.now() / 1000): boolean {
  if (rec.state !== "AUTH_HOLD" && rec.state !== "HUMAN_ACTIVE") return false;
  return typeof rec.expires_at !== "number" || !Number.isFinite(rec.expires_at) || nowSec >= rec.expires_at;
}

function listSessions(): AuthHoldSessionRecord[] {
  const dir = authHoldStateDir();
  if (!existsSync(dir)) return [];
  const out: AuthHoldSessionRecord[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry), "utf8")) as AuthHoldSessionRecord;
      out.push(parsed);
    } catch {
      // skip partial/corrupt files
    }
  }
  return out;
}

function runAuthHoldCli(args: string[]): boolean {
  const stateDir = authHoldStateDir();
  const candidates = [
    join(homedir(), ".local", "bin", "auth-hold"),
    "/usr/local/bin/auth-hold",
  ];
  const bin = candidates.find((p) => existsSync(p)) ?? candidates[0]!;
  const res = spawnSync(bin, ["--state-dir", stateDir, ...args], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, AUTH_HOLD_STATE_DIR: stateDir },
  });
  return res.status === 0;
}

function jsonNoStore(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * Handle `/api/auth-hold/*` and `/auth-hold/*` HTTP + WebSocket upgrade requests.
 * Fails closed (`401` when `!auth?.authenticated`, `403` when `auth.readOnly`).
 */
export function handleAuthHoldRequest(
  request: Request,
  pathname: string,
  auth: AuthHoldAccessContext,
  upgradeWs?: (data: AuthHoldWsBridgeData, headers?: HeadersInit) => boolean,
): Response | undefined {
  const isWsPath = /^\/auth-hold\/[A-Za-z0-9._-]+\/websockify$/.test(pathname);

  if (!auth || auth.authenticated !== true) {
    return isWsPath
      ? new Response("unauthorized", { status: 401, headers: { "cache-control": "no-store" } })
      : jsonNoStore({ error: { code: "unauthorized", message: "token required" } }, 401);
  }
  if (auth.readOnly) {
    return isWsPath
      ? new Response("forbidden", { status: 403, headers: { "cache-control": "no-store" } })
      : jsonNoStore({ error: { code: "read_only", message: "this device can only watch" } }, 403);
  }

  if (pathname === "/api/auth-hold/queue" && request.method === "GET") {
    runAuthHoldCli(["reap"]);
    const nowSec = Date.now() / 1000;
    const sessions = listSessions().map((s) =>
      isRecordExpired(s, nowSec) ? { ...s, state: "EXPIRED" as const } : s,
    );
    return jsonNoStore({ sessions });
  }

  const resumeMatch = pathname.match(/^\/api\/auth-hold\/([A-Za-z0-9._-]+)\/resume$/);
  if (resumeMatch && request.method === "POST") {
    const sid = resumeMatch[1]!;
    const existing = loadSession(sid);
    if (!existing) {
      return jsonNoStore({ error: { code: "not_found", message: "unknown AUTH_HOLD session" } }, 404);
    }
    if (isRecordExpired(existing)) {
      runAuthHoldCli(["reap"]);
      return jsonNoStore({ error: { code: "session_expired", message: "AUTH_HOLD session expired" } }, 410);
    }
    if (!runAuthHoldCli(["resume", sid])) {
      const reloaded = loadSession(sid);
      if (reloaded?.state === "EXPIRED") {
        return jsonNoStore({ error: { code: "session_expired", message: "AUTH_HOLD session expired" } }, 410);
      }
      return jsonNoStore({ error: { code: "resume_failed", message: "Unable to resume AUTH_HOLD session" } }, 409);
    }
    return jsonNoStore({ session: loadSession(sid) });
  }

  const wsMatch = pathname.match(/^\/auth-hold\/([A-Za-z0-9._-]+)\/websockify$/);
  if (wsMatch) {
    const sid = wsMatch[1]!;
    const rec = loadSession(sid);
    if (!rec) {
      return new Response("AUTH_HOLD session not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (isRecordExpired(rec)) {
      runAuthHoldCli(["reap"]);
      return new Response("AUTH_HOLD session expired", { status: 410, headers: { "cache-control": "no-store" } });
    }
    if ((rec.state !== "AUTH_HOLD" && rec.state !== "HUMAN_ACTIVE") || !rec.ws_port) {
      return new Response("AUTH_HOLD session inactive", { status: 410, headers: { "cache-control": "no-store" } });
    }
    if (rec.state === "AUTH_HOLD") {
      if (!runAuthHoldCli(["activate", sid])) {
        const after = loadSession(sid);
        if (!after || after.state === "EXPIRED" || isRecordExpired(after)) {
          return new Response("AUTH_HOLD session expired", { status: 410, headers: { "cache-control": "no-store" } });
        }
      }
    }
    if (!upgradeWs) {
      return new Response("WebSocket upgrade handler not bound", { status: 501 });
    }
    const sec = loadSessionSecret(sid);
    const proto = request.headers.get("sec-websocket-protocol");
    const headers = proto?.includes("binary") ? { "sec-websocket-protocol": "binary" } : undefined;
    const ok = upgradeWs(
      {
        kind: "auth-hold-ws",
        sessionId: sid,
        targetWsPort: rec.ws_port,
        wsToken: sec?.ws_token || undefined,
        expiresAtSec: rec.expires_at,
      },
      headers,
    );
    return ok ? undefined : new Response("websocket upgrade required", { status: 426 });
  }

  const assetMatch = pathname.match(/^\/auth-hold\/([A-Za-z0-9._-]+)\/(.+)$/);
  if (assetMatch && (request.method === "GET" || request.method === "HEAD")) {
    const sid = assetMatch[1]!;
    const relPath = assetMatch[2]!;
    const rec = loadSession(sid);
    if (!rec) {
      return jsonNoStore({ error: { code: "not_found", message: "unknown AUTH_HOLD session" } }, 404);
    }
    if (isRecordExpired(rec)) {
      runAuthHoldCli(["reap"]);
      return jsonNoStore({ error: { code: "session_expired", message: "session expired" } }, 410);
    }
    if (rec.state !== "AUTH_HOLD" && rec.state !== "HUMAN_ACTIVE") {
      return jsonNoStore({ error: { code: "session_closed", message: `session is ${rec.state}` } }, 410);
    }
    if (rec.state === "AUTH_HOLD") {
      if (!runAuthHoldCli(["activate", sid])) {
        const after = loadSession(sid);
        if (!after || after.state === "EXPIRED" || isRecordExpired(after)) {
          return jsonNoStore({ error: { code: "session_expired", message: "session expired" } }, 410);
        }
      }
    }

    const rootReal = realpathSync(novncDir());
    let targetReal: string;
    try {
      targetReal = realpathSync(join(rootReal, relPath));
    } catch {
      return jsonNoStore({ error: { code: "not_found", message: "noVNC asset not found" } }, 404);
    }
    if (!targetReal.startsWith(rootReal + sep) || !statSync(targetReal).isFile()) {
      return jsonNoStore({ error: { code: "not_found", message: "noVNC asset not found" } }, 404);
    }

    const ext = extname(targetReal).toLowerCase();
    const responseHeaders = {
      "content-type": MIME_BY_EXT[ext] || "application/octet-stream",
      "cache-control": "no-store",
      "x-frame-options": "SAMEORIGIN",
    };

    if (targetReal.endsWith(`${sep}vnc_lite.html`)) {
      let html = readFileSync(targetReal, "utf8").replace(
        "readQueryVariable('path', 'websockify')",
        `readQueryVariable('path', ${JSON.stringify(`auth-hold/${sid}/websockify`)})`,
      );
      const sec = loadSessionSecret(sid);
      if (sec?.vnc_password) {
        html = html.replace(
          "readQueryVariable('password')",
          `readQueryVariable('password', ${JSON.stringify(sec.vnc_password)})`,
        );
      }
      return new Response(html, { status: 200, headers: responseHeaders });
    }

    return new Response(Bun.file(targetReal), { status: 200, headers: responseHeaders });
  }

  return jsonNoStore({ error: { code: "not_found", message: "unknown AUTH_HOLD route" } }, 404);
}

/**
 * Loopback WebSocket bridge helper connecting an upgraded Ovis client socket to
 * `ws://127.0.0.1:<ws_port>/websockify?token=<per_session_secret>`.
 */
export const authHoldWebSocketHandlers = {
  open(ws: {
    data: AuthHoldWsBridgeData;
    send: (d: string | Uint8Array) => unknown;
    close: (code?: number, reason?: string) => void;
  }) {
    const rec = loadSession(ws.data.sessionId);
    if (!rec || isRecordExpired(rec) || (rec.state !== "AUTH_HOLD" && rec.state !== "HUMAN_ACTIVE")) {
      runAuthHoldCli(["reap"]);
      try {
        ws.close(1008, "AUTH_HOLD session expired");
      } catch {
        // already closed
      }
      return;
    }

    const expiresAtSec = ws.data.expiresAtSec ?? rec.expires_at;
    const ttlMs = Math.min(MAX_TTL_MS, Math.max(0, expiresAtSec * 1000 - Date.now()));
    const timer = setTimeout(() => {
      ws.data.expiryTimer = undefined;
      runAuthHoldCli(["reap"]);
      try {
        ws.data.upstream?.close();
      } catch {
        // ignore
      }
      try {
        ws.close(1008, "AUTH_HOLD session expired");
      } catch {
        // ignore
      }
    }, ttlMs);
    timer.unref?.();
    ws.data.expiryTimer = timer;

    const qs = ws.data.wsToken ? `?token=${encodeURIComponent(ws.data.wsToken)}` : "";
    const upstream = new WebSocket(`ws://127.0.0.1:${ws.data.targetWsPort}/websockify${qs}`, ["binary"]);
    upstream.binaryType = "arraybuffer";
    ws.data.upstream = upstream;
    upstream.onopen = () => {
      const queued = ws.data.pending;
      ws.data.pending = undefined;
      if (queued && upstream.readyState === WebSocket.OPEN) {
        for (const frame of queued) upstream.send(frame);
      }
    };
    upstream.onmessage = (ev: MessageEvent) => {
      try {
        if (typeof ev.data === "string") ws.send(ev.data);
        else if (ev.data instanceof ArrayBuffer) ws.send(new Uint8Array(ev.data));
      } catch {
        upstream.close();
      }
    };
    upstream.onclose = () => {
      try {
        ws.close();
      } catch {
        // already closed
      }
    };
    upstream.onerror = () => {
      try {
        ws.close();
      } catch {
        // already closed
      }
    };
  },
  message(ws: { data: AuthHoldWsBridgeData }, message: string | Buffer | Uint8Array) {
    const payload: string | ArrayBuffer = typeof message === "string" ? message : new Uint8Array(message).buffer;
    const upstream = ws.data.upstream;
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      upstream.send(payload);
    } else if (upstream && upstream.readyState === WebSocket.CONNECTING) {
      ws.data.pending ??= [];
      if (ws.data.pending.length < MAX_PENDING_WS_FRAMES) ws.data.pending.push(payload);
    }
  },
  close(ws: { data: AuthHoldWsBridgeData }) {
    if (ws.data.expiryTimer !== undefined) {
      clearTimeout(ws.data.expiryTimer);
      ws.data.expiryTimer = undefined;
    }
    ws.data.pending = undefined;
    try {
      ws.data.upstream?.close();
    } catch {
      // ignore
    }
  },
};
