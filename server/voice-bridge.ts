import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { badRequest, isJsonObject, jsonResponse, setRequestRoute } from "./http.ts";
import {
  CODEX_LIVE_CLIENT_EVENT_KINDS,
  type CodexLiveClientTelemetryKind,
  type CodexLiveVoiceManager,
} from "./voice-codex-live.ts";
import { readRecentVoiceLogs, VOICE_AGENT_NAME, VOICE_LOG_PATH, type VoicePipelineManager } from "./voice-pipeline.ts";

export interface LiveKitTokenGrants {
  room?: string;
  roomJoin?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
}

export interface LiveKitTokenOptions {
  apiKey: string;
  apiSecret: string;
  room: string;
  identity?: string;
  name?: string;
  metadata?: string;
  ttlSeconds?: number;
  grants?: Partial<LiveKitTokenGrants>;
}

export interface LiveKitDecodedToken {
  header: {
    alg: string;
    typ: string;
  };
  payload: {
    iss: string;
    sub: string;
    jti?: string;
    iat: number;
    nbf: number;
    exp: number;
    name?: string;
    metadata?: string;
    video?: LiveKitTokenGrants;
  };
}

export interface VoiceCredentials {
  livekitApiKey?: string;
  livekitApiSecret?: string;
  livekitUrl?: string;
  deepgramApiKey?: string;
  cartesiaApiKey?: string;
  ttsProvider?: "deepgram" | "cartesia";
  deepgramTtsModel?: string;
  brainApiKey?: string;
  brainUrl?: string;
  brainModel?: string;
  fallbackBrainUrl?: string;
  fallbackBrainModel?: string;
  brainKeyName?: string;
  clickupApiToken?: string;
  linearApiKey?: string;
}

export interface VoiceBridgeOptions {
  credentials?: VoiceCredentials;
  vaultPath?: string;
  pipelineManager?: VoicePipelineManager;
  codexLiveManager?: CodexLiveVoiceManager;
  autoJoinAgent?: boolean;
}

const DEFAULT_VAULT_PATH = process.env.OVIS_VOICE_VAULT_PATH || join(homedir(), ".config/ovis/voice-vault.json");
const DEFAULT_TTL_SECONDS = 3600 * 6; // 6 hours

export function base64UrlEncode(data: string | Buffer): string {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return buf.toString("base64url");
}

export function base64UrlDecode(str: string): string {
  return Buffer.from(str, "base64url").toString("utf8");
}

/**
 * Mint a standard LiveKit HS256 JWT access token.
 */
export function mintLiveKitToken(options: LiveKitTokenOptions): string {
  const {
    apiKey,
    apiSecret,
    room,
    identity = `ovis-user-${randomBytes(4).toString("hex")}`,
    name,
    metadata,
    ttlSeconds = DEFAULT_TTL_SECONDS,
    grants = {},
  } = options;

  if (!apiKey || !apiSecret) {
    throw new Error("LiveKit apiKey and apiSecret are required to mint access token");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };

  const videoGrant: LiveKitTokenGrants = {
    room,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    ...grants,
  };

  const payload: Record<string, unknown> = {
    iss: apiKey,
    sub: identity,
    jti: randomUUID(),
    nbf: now - 5,
    iat: now,
    exp: now + ttlSeconds,
    video: videoGrant,
  };

  if (name) payload.name = name;
  if (metadata) payload.metadata = metadata;

  const encHeader = base64UrlEncode(JSON.stringify(header));
  const encPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = createHmac("sha256", apiSecret)
    .update(`${encHeader}.${encPayload}`)
    .digest();

  return `${encHeader}.${encPayload}.${base64UrlEncode(signature)}`;
}

/**
 * Verify and decode a LiveKit JWT token.
 */
export function verifyLiveKitToken(token: string, apiSecret: string): LiveKitDecodedToken {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid JWT format");
  }

  const [encHeader, encPayload, encSignature] = parts;
  if (!encHeader || !encPayload || !encSignature) {
    throw new Error("Invalid JWT format");
  }
  const expectedSig = base64UrlEncode(
    createHmac("sha256", apiSecret)
      .update(`${encHeader}.${encPayload}`)
      .digest()
  );

  if (expectedSig !== encSignature) {
    throw new Error("Invalid JWT signature");
  }

  const header = JSON.parse(base64UrlDecode(encHeader));
  const payload = JSON.parse(base64UrlDecode(encPayload));

  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) {
    throw new Error("Token has expired");
  }
  if (payload.nbf && payload.nbf > now) {
    throw new Error("Token is not yet valid");
  }

  return { header, payload };
}

/**
 * Load credentials from environment or vault JSON.
 */
export function loadVoiceCredentials(options: VoiceBridgeOptions = {}): VoiceCredentials {
  if (options.credentials) return options.credentials;

  let vault: Record<string, string> = {};
  const vaultPath = options.vaultPath ?? DEFAULT_VAULT_PATH;
  if (existsSync(vaultPath)) {
    try {
      vault = JSON.parse(readFileSync(vaultPath, "utf8"));
    } catch {
      // Ignore parse errors, fall through to process.env
    }
  }

  const masterEnvPath = join(homedir(), ".config/vault/master.env");
  if (existsSync(masterEnvPath)) {
    try {
      const lines = readFileSync(masterEnvPath, "utf8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx !== -1) {
          const k = trimmed.slice(0, eqIdx).replace(/^export\s+/, "").trim();
          let v = trimmed.slice(eqIdx + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (k && !vault[k]) {
            vault[k] = v;
          }
        }
      }
    } catch {
      // Ignore parse errors
    }
  }

  const get = (key: string): string | undefined => process.env[key] || vault[key];

  // Prefer an explicit VOICE_BRAIN_URL or local OpenAI-compatible server before cloud fallbacks.
  const localKey = get("LOCAL_LLM_API_KEY");
  const openrouterKey = get("OPENROUTER_API_KEY");
  const explicitUrl = process.env.VOICE_BRAIN_URL || get("VOICE_BRAIN_URL");
  const explicitModel = process.env.VOICE_BRAIN_MODEL || get("VOICE_BRAIN_MODEL");
  const useLocal = !explicitUrl && Boolean(localKey);

  const brainKeyName =
    process.env.VOICE_BRAIN_KEY_NAME ||
    (useLocal ? "LOCAL_LLM_API_KEY" : openrouterKey ? "OPENROUTER_API_KEY" : "LOCAL_LLM_API_KEY");
  const brainApiKey = get(brainKeyName) || localKey || openrouterKey;
  const brainUrl =
    explicitUrl ||
    (useLocal
      ? "http://127.0.0.1:11434/v1/chat/completions"
      : brainApiKey?.startsWith("sk-or-")
        ? "https://openrouter.ai/api/v1/chat/completions"
        : "http://127.0.0.1:11434/v1/chat/completions");
  const brainModel =
    explicitModel ||
    (useLocal
      ? "local-default"
      : brainApiKey?.startsWith("sk-or-")
        ? "deepseek/deepseek-v4.1-flash"
        : "local-default");
  const fallbackBrainUrl =
    process.env.VOICE_BRAIN_FALLBACK_URL ||
    get("VOICE_BRAIN_FALLBACK_URL") ||
    brainUrl;
  const fallbackBrainModel =
    process.env.VOICE_BRAIN_FALLBACK_MODEL ||
    get("VOICE_BRAIN_FALLBACK_MODEL") ||
    brainModel;

  const rawTts = (process.env.VOICE_TTS_PROVIDER || get("VOICE_TTS_PROVIDER") || "").toLowerCase();
  const ttsProvider: "deepgram" | "cartesia" =
    rawTts === "cartesia" ? "cartesia" : get("DEEPGRAM_API_KEY") ? "deepgram" : "cartesia";
  const deepgramTtsModel = process.env.DEEPGRAM_TTS_MODEL || get("DEEPGRAM_TTS_MODEL") || "aura-2-orion-en";

  return {
    livekitApiKey: get("LIVEKIT_API_KEY"),
    livekitApiSecret: get("LIVEKIT_API_SECRET"),
    livekitUrl: get("LIVEKIT_URL"),
    deepgramApiKey: get("DEEPGRAM_API_KEY"),
    cartesiaApiKey: get("CARTESIA_API_KEY"),
    ttsProvider,
    deepgramTtsModel,
    brainApiKey,
    brainUrl,
    brainModel,
    fallbackBrainUrl,
    fallbackBrainModel,
    brainKeyName,
    clickupApiToken: get("CLICKUP_API_TOKEN"),
    linearApiKey: get("LINEAR_API_KEY"),
  };
}

export async function handleVoiceBridgeRequest(
  request: Request,
  pathname: string,
  options: VoiceBridgeOptions = {}
): Promise<Response> {
  const noStore = { "cache-control": "no-store" };

  if (pathname === "/api/voice/status") {
    setRequestRoute(pathname);
    if (request.method !== "GET") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET /api/voice/status" } }, 405, { allow: "GET" });
    }

    const creds = loadVoiceCredentials(options);
    const hasLiveKit = Boolean(creds.livekitApiKey && creds.livekitApiSecret && creds.livekitUrl);
    const hasDeepgram = Boolean(creds.deepgramApiKey);
    const hasCartesia = Boolean(creds.cartesiaApiKey);
    const hasBrain = Boolean(creds.brainApiKey);
    const codexLive = options.codexLiveManager ? options.codexLiveManager.getStatus() : undefined;
    const hasCodexLive = Boolean(codexLive?.available);

    const status = hasLiveKit || hasCodexLive ? "ready" : "not_configured";
    const defaultEngine = hasCodexLive ? "codex-live" : "spark-livekit";

    return jsonResponse(
      {
        status,
        agentName: VOICE_AGENT_NAME,
        defaultEngine,
        hasLiveKit,
        hasDeepgram,
        hasCartesia,
        hasBrain,
        hasCodexLive,
        ...(codexLive ? { codexLive } : {}),
        ttsProvider: creds.ttsProvider ?? (hasDeepgram ? "deepgram" : "cartesia"),
        deepgramTtsModel: creds.deepgramTtsModel ?? "aura-2-orion-en",
        brainModel: creds.brainModel || "thinkingmachines/Inkling-2-Mini",
        brainUrl: creds.brainUrl || "http://127.0.0.1:11434/v1/chat/completions",
        activeRooms: options.pipelineManager ? options.pipelineManager.activeRooms() : [],
      },
      200,
      noStore
    );
  }

  if (pathname === "/api/voice/codex-live/start") {
    setRequestRoute(pathname);
    if (request.method !== "POST") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/voice/codex-live/start" } }, 405, { allow: "POST" });
    }
    const manager = options.codexLiveManager;
    if (!manager) {
      return jsonResponse({ error: { code: "codex_live_unavailable", message: "Codex Live voice bridge is not configured." } }, 503, noStore);
    }

    const rawBody = await request.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return badRequest("invalid_json", "request body must be JSON");
    }
    if (!isJsonObject(parsed)) {
      return badRequest("invalid_body", "request body must be a JSON object");
    }

    const sdp = typeof parsed.sdp === "string" ? parsed.sdp : "";
    if (!sdp.trim()) {
      return badRequest("missing_sdp", "Field 'sdp' is required.");
    }
    const voice = typeof parsed.voice === "string" && parsed.voice.trim() ? parsed.voice.trim() : null;
    const model = typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : null;
    const paneId = typeof parsed.paneId === "string" && parsed.paneId.trim()
      ? parsed.paneId.trim()
      : (typeof parsed.pane_id === "string" && parsed.pane_id.trim() ? parsed.pane_id.trim() : null);

    try {
      const started = await manager.startSession({ sdp, voice, model, paneId });
      return jsonResponse(started, 200, noStore);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse({ error: { code: "codex_live_start_failed", message } }, 502, noStore);
    }
  }

  if (pathname === "/api/voice/codex-live/events") {
    setRequestRoute(pathname);
    if (request.method !== "GET") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET /api/voice/codex-live/events" } }, 405, { allow: "GET" });
    }
    const manager = options.codexLiveManager;
    if (!manager) {
      return jsonResponse({ error: { code: "codex_live_unavailable", message: "Codex Live voice bridge is not configured." } }, 503, noStore);
    }
    const url = new URL(request.url);
    const sessionId = (url.searchParams.get("sessionId") ?? "").trim();
    if (!sessionId) {
      return badRequest("missing_session_id", "Query parameter 'sessionId' is required.");
    }

    let unsubscribe: (() => void) | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const push = (payload: string) => {
          try {
            controller.enqueue(encoder.encode(payload));
          } catch {
            cleanup();
          }
        };
        const cleanup = () => {
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
        };

        unsubscribe = manager.subscribeEvents(sessionId, (event) => {
          push(`data: ${JSON.stringify(event)}\n\n`);
          if (event.type === "closed") {
            cleanup();
            try { controller.close(); } catch { /* ignore */ }
          }
        });

        if (!unsubscribe) {
          push(`data: ${JSON.stringify({ type: "closed", sessionId, reason: "session_not_found" })}\n\n`);
          try { controller.close(); } catch { /* ignore */ }
          return;
        }

        push(`: connected ${sessionId}\n\n`);
        keepaliveTimer = setInterval(() => push(`: keepalive\n\n`), 15_000);
        request.signal.addEventListener("abort", cleanup, { once: true });
      },
      cancel() {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        "connection": "keep-alive",
      },
    });
  }

  if (pathname === "/api/voice/codex-live/pane") {
    setRequestRoute(pathname);
    if (request.method !== "POST") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/voice/codex-live/pane" } }, 405, { allow: "POST" });
    }
    const manager = options.codexLiveManager;
    if (!manager) {
      return jsonResponse({ error: { code: "codex_live_unavailable", message: "Codex Live voice bridge is not configured." } }, 503, noStore);
    }
    const rawBody = await request.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return badRequest("invalid_json", "request body must be JSON");
    }
    if (!isJsonObject(parsed)) {
      return badRequest("invalid_body", "request body must be a JSON object");
    }
    const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
    const paneId = typeof parsed.paneId === "string" ? parsed.paneId.trim() || null : null;
    if (!sessionId) {
      return badRequest("missing_session_id", "Field 'sessionId' is required.");
    }
    const updated = manager.setActivePane(sessionId, paneId);
    return jsonResponse({ ok: updated, sessionId, paneId }, updated ? 200 : 404, noStore);
  }

  if (pathname === "/api/voice/codex-live/telemetry") {
    setRequestRoute(pathname);
    if (request.method !== "POST") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/voice/codex-live/telemetry" } }, 405, { allow: "POST" });
    }
    const manager = options.codexLiveManager;
    if (!manager) {
      return jsonResponse({ error: { code: "codex_live_unavailable", message: "Codex Live voice bridge is not configured." } }, 503, noStore);
    }
    const MAX_TELEMETRY_BYTES = 4096;
    if (Number(request.headers.get("content-length")) > MAX_TELEMETRY_BYTES) {
      return jsonResponse({ error: { code: "payload_too_large", message: "Telemetry payload exceeds 4 KiB." } }, 413, noStore);
    }
    let rawBody = "";
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_TELEMETRY_BYTES) {
            void reader.cancel().catch(() => {});
            return jsonResponse({ error: { code: "payload_too_large", message: "Telemetry payload exceeds 4 KiB." } }, 413, noStore);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      rawBody = new TextDecoder().decode(Buffer.concat(chunks));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return badRequest("invalid_json", "request body must be JSON");
    }
    if (!isJsonObject(parsed)) {
      return badRequest("invalid_body", "request body must be a JSON object");
    }
    const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
    const kind = typeof parsed.kind === "string" ? parsed.kind.trim() : "";
    if (!sessionId) {
      return badRequest("missing_session_id", "Field 'sessionId' is required.");
    }
    if (!(CODEX_LIVE_CLIENT_EVENT_KINDS as readonly string[]).includes(kind)) {
      return badRequest("invalid_kind", "Field 'kind' is not a supported client telemetry kind.");
    }
    const state = typeof parsed.state === "string" && parsed.state.trim() ? parsed.state.trim().slice(0, 48) : undefined;
    const detail = typeof parsed.detail === "string" && parsed.detail.trim() ? parsed.detail.trim().slice(0, 160) : undefined;
    const visibility =
      parsed.visibility === "visible" || parsed.visibility === "hidden" || parsed.visibility === "unknown"
        ? parsed.visibility
        : undefined;
    const online = typeof parsed.online === "boolean" ? parsed.online : undefined;

    const outcome = manager.recordClientEvent(sessionId, {
      kind: kind as CodexLiveClientTelemetryKind,
      ...(state ? { state } : {}),
      ...(detail ? { detail } : {}),
      ...(visibility ? { visibility } : {}),
      ...(online !== undefined ? { online } : {}),
    });
    if (outcome === "rate_limited") {
      return jsonResponse({ ok: false, error: { code: "rate_limited", message: "Voice client telemetry rate limited." }, sessionId }, 429, noStore);
    }
    return jsonResponse({ ok: outcome === "ok", sessionId }, outcome === "ok" ? 200 : 404, noStore);
  }

  if (pathname === "/api/voice/codex-live/stop") {
    setRequestRoute(pathname);
    if (request.method !== "POST") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/voice/codex-live/stop" } }, 405, { allow: "POST" });
    }
    const manager = options.codexLiveManager;
    if (!manager) {
      return jsonResponse({ ok: true, stopped: false }, 200, noStore);
    }
    const rawBody = await request.text();
    let sessionId: string | undefined;
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return badRequest("invalid_json", "request body must be JSON");
      }
      if (!isJsonObject(parsed)) {
        return badRequest("invalid_body", "request body must be a JSON object");
      }
      if (typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
        sessionId = parsed.sessionId.trim();
      }
    }
    if (sessionId) {
      const stopped = await manager.stopSession(sessionId);
      return jsonResponse({ ok: true, stopped, sessionId }, 200, noStore);
    }
    await manager.stopAll();
    return jsonResponse({ ok: true, stopped: true }, 200, noStore);
  }

  if (pathname === "/api/voice/token") {
    setRequestRoute(pathname);
    if (request.method !== "GET") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET /api/voice/token" } }, 405, { allow: "GET" });
    }

    const creds = loadVoiceCredentials(options);
    if (!creds.livekitApiKey || !creds.livekitApiSecret || !creds.livekitUrl) {
      return jsonResponse(
        {
          error: {
            code: "credentials_missing",
            message: "LiveKit credentials not configured",
          },
        },
        500,
        noStore
      );
    }

    const url = new URL(request.url);
    const requestedRoom = url.searchParams.get("room");
    const sessionId = url.searchParams.get("sessionId");
    const requestedIdentity = url.searchParams.get("identity");
    const requestedPaneId = url.searchParams.get("paneId") ?? url.searchParams.get("pane_id");
    const activePaneId = requestedPaneId?.trim() || null;

    const roomName = requestedRoom || (sessionId ? `ovis-voice-${sessionId}` : `ovis-voice-${randomBytes(4).toString("hex")}`);
    const identity = requestedIdentity || `ovis-user-${randomBytes(4).toString("hex")}`;

    const token = mintLiveKitToken({
      apiKey: creds.livekitApiKey,
      apiSecret: creds.livekitApiSecret,
      room: roomName,
      identity,
    });

    if (options.pipelineManager && options.autoJoinAgent !== false) {
      void options.pipelineManager.ensureSession(roomName, creds, undefined, { activePaneId }).catch((error) => {
        console.error(
          `Voice agent failed to join ${roomName}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }

    return jsonResponse(
      {
        token,
        serverUrl: creds.livekitUrl,
        roomName,
      },
      200,
      noStore
    );
  }

  if (pathname === "/api/voice/simulate") {
    setRequestRoute(pathname);
    if (request.method !== "POST") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/voice/simulate" } }, 405, { allow: "POST" });
    }

    const rawBody = await request.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return badRequest("invalid_json", "request body must be JSON");
    }
    if (!isJsonObject(parsed)) {
      return badRequest("invalid_body", "request body must be a JSON object");
    }

    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    if (!text) {
      return badRequest("missing_text", "Field 'text' is required.");
    }

    const roomName = typeof parsed.room === "string" && parsed.room.trim()
      ? parsed.room.trim()
      : (typeof parsed.roomName === "string" && parsed.roomName.trim() ? parsed.roomName.trim() : "ovis-voice-simulate");
    const activePaneId = typeof parsed.paneId === "string" && parsed.paneId.trim() ? parsed.paneId.trim() : null;
    const speakTts = Boolean(parsed.speakTts);

    const creds = loadVoiceCredentials(options);
    const manager = options.pipelineManager;
    if (!manager) {
      return jsonResponse({ error: { code: "no_manager", message: "VoicePipelineManager is not available." } }, 500, noStore);
    }

    const result = await manager.simulateTurn(roomName, text, creds, { activePaneId, speakTts });
    return jsonResponse(result, 200, noStore);
  }

  if (pathname === "/api/voice/disconnect") {
    setRequestRoute(pathname);
    if (request.method !== "POST") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST /api/voice/disconnect" } }, 405, { allow: "POST" });
    }

    const url = new URL(request.url);
    let roomName = url.searchParams.get("room") ?? undefined;
    const sessionId = url.searchParams.get("sessionId");
    if (!roomName && sessionId) {
      roomName = `ovis-voice-${sessionId}`;
    }

    const rawBody = await request.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return badRequest("invalid_json", "request body must be JSON");
      }
      if (!isJsonObject(parsed)) {
        return badRequest("invalid_body", "request body must be a JSON object");
      }
      if (typeof parsed.roomName === "string" && parsed.roomName.trim()) {
        roomName = parsed.roomName.trim();
      } else if (typeof parsed.room === "string" && parsed.room.trim()) {
        roomName = parsed.room.trim();
      } else if (typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
        roomName = `ovis-voice-${parsed.sessionId.trim()}`;
      }
    }

    if (roomName) {
      const disconnected = options.pipelineManager
        ? await options.pipelineManager.disconnectRoom(roomName)
        : false;
      return jsonResponse({ ok: true, disconnected, roomName }, 200, noStore);
    }

    await options.pipelineManager?.stopAll();
    return jsonResponse({ ok: true, disconnected: true }, 200, noStore);
  }

  if (pathname === "/api/voice/history") {
    setRequestRoute(pathname);
    if (request.method !== "GET") {
      return jsonResponse({ error: { code: "method_not_allowed", message: "Use GET /api/voice/history" } }, 405, { allow: "GET" });
    }

    const url = new URL(request.url);
    const room = url.searchParams.get("room") || undefined;
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    const format = url.searchParams.get("format");

    const history = [
      ...(options.pipelineManager?.getVoiceHistory(room, limit) ?? []),
      ...(options.codexLiveManager?.getVoiceHistory(room, limit) ?? []),
    ]
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .slice(-limit);
    const activeRooms = [
      ...(options.pipelineManager?.activeRooms() ?? []),
      ...(options.codexLiveManager?.activeSessions() ?? []),
    ];

    if (format === "text") {
      const textLines = readRecentVoiceLogs(limit).join("\n");
      return new Response(textLines, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", ...noStore },
      });
    }

    return jsonResponse(
      {
        activeRooms,
        history,
        logPath: VOICE_LOG_PATH,
      },
      200,
      noStore
    );
  }

  return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
}
