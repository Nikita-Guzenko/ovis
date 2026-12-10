import { describe, expect, it } from "bun:test";
import {
  handleVoiceBridgeRequest,
  loadVoiceCredentials,
  mintLiveKitToken,
  verifyLiveKitToken,
  type VoiceBridgeOptions,
} from "./voice-bridge.ts";
import type { VoicePipelineManager } from "./voice-pipeline.ts";

const MOCK_API_KEY = "LIVEKIT_TEST_KEY";
const MOCK_API_SECRET = "livekit-test-secret-placeholder";
const MOCK_URL = "wss://example.livekit.cloud";

const mockOptions: VoiceBridgeOptions = {
  credentials: {
    livekitApiKey: MOCK_API_KEY,
    livekitApiSecret: MOCK_API_SECRET,
    livekitUrl: MOCK_URL,
    deepgramApiKey: "mock-deepgram-key",
    cartesiaApiKey: "mock-cartesia-key",
  },
};

// 28 Nov 2026: Shortest feedback loop for unit & logic testing of LiveKit token minting, voice bridge REST routes, and credential loading.
describe("LiveKit Token Minting (Unit)", () => {
  it("mints a valid HS256 JWT with LiveKit video grants", () => {
    const room = "ovis-voice-test123";
    const identity = "ovis-user-abc";

    const token = mintLiveKitToken({
      apiKey: MOCK_API_KEY,
      apiSecret: MOCK_API_SECRET,
      room,
      identity,
    });

    expect(token).toBeDefined();
    expect(typeof token).toBe("string");
    expect(token.split(".").length).toBe(3);

    const decoded = verifyLiveKitToken(token, MOCK_API_SECRET);
    expect(decoded.header.alg).toBe("HS256");
    expect(decoded.header.typ).toBe("JWT");

    expect(decoded.payload.iss).toBe(MOCK_API_KEY);
    expect(decoded.payload.sub).toBe(identity);
    expect(decoded.payload.video).toBeDefined();
    expect(decoded.payload.video?.room).toBe(room);
    expect(decoded.payload.video?.roomJoin).toBe(true);
    expect(decoded.payload.video?.canPublish).toBe(true);
    expect(decoded.payload.video?.canSubscribe).toBe(true);
    expect(decoded.payload.video?.canPublishData).toBe(true);

    const now = Math.floor(Date.now() / 1000);
    expect(decoded.payload.exp).toBeGreaterThan(now);
    expect(decoded.payload.nbf).toBeLessThanOrEqual(now);
  });

  it("throws on invalid signature verification", () => {
    const token = mintLiveKitToken({
      apiKey: MOCK_API_KEY,
      apiSecret: MOCK_API_SECRET,
      room: "test-room",
    });

    expect(() => verifyLiveKitToken(token, "wrong-secret")).toThrow("Invalid JWT signature");
  });

  it("throws when missing apiKey or apiSecret", () => {
    expect(() =>
      mintLiveKitToken({
        apiKey: "",
        apiSecret: MOCK_API_SECRET,
        room: "test-room",
      })
    ).toThrow();

    expect(() =>
      mintLiveKitToken({
        apiKey: MOCK_API_KEY,
        apiSecret: "",
        room: "test-room",
      })
    ).toThrow();
  });
});

describe("GET /api/voice/token", () => {
  it("returns HTTP 200 with JWT token, serverUrl, and roomName", async () => {
    const req = new Request("http://localhost/api/voice/token", { method: "GET" });
    const start = performance.now();
    const res = await handleVoiceBridgeRequest(req, "/api/voice/token", mockOptions);
    const duration = performance.now() - start;

    expect(res.status).toBe(200);
    expect(duration).toBeLessThan(50); // Smoke test: < 50ms

    const data = await res.json() as { token: string; serverUrl: string; roomName: string };
    expect(data.serverUrl).toBe(MOCK_URL);
    expect(data.roomName).toMatch(/^ovis-voice-/);
    expect(data.token).toBeDefined();

    const decoded = verifyLiveKitToken(data.token, MOCK_API_SECRET);
    expect(decoded.payload.video?.room).toBe(data.roomName);
    expect(decoded.payload.video?.roomJoin).toBe(true);
    expect(decoded.payload.video?.canPublish).toBe(true);
    expect(decoded.payload.video?.canSubscribe).toBe(true);
  });

  it("accepts custom room query parameter (e.g. room=ovis-user)", async () => {
    const req = new Request("http://localhost/api/voice/token?room=ovis-user", { method: "GET" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/token", mockOptions);

    expect(res.status).toBe(200);
    const data = await res.json() as { token: string; serverUrl: string; roomName: string };
    expect(data.roomName).toBe("ovis-user");

    const decoded = verifyLiveKitToken(data.token, MOCK_API_SECRET);
    expect(decoded.payload.video?.room).toBe("ovis-user");
  });

  it("accepts custom sessionId query parameter", async () => {
    const req = new Request("http://localhost/api/voice/token?sessionId=test-session-42", { method: "GET" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/token", mockOptions);

    expect(res.status).toBe(200);
    const data = await res.json() as { token: string; serverUrl: string; roomName: string };
    expect(data.roomName).toBe("ovis-voice-test-session-42");

    const decoded = verifyLiveKitToken(data.token, MOCK_API_SECRET);
    expect(decoded.payload.video?.room).toBe("ovis-voice-test-session-42");
  });

  it("returns 500 when credentials are missing", async () => {
    const emptyOptions: VoiceBridgeOptions = {
      credentials: {},
      vaultPath: "/nonexistent/vault.json",
    };
    const req = new Request("http://localhost/api/voice/token", { method: "GET" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/token", emptyOptions);

    expect(res.status).toBe(500);
    const data = await res.json() as { error: { code: string; message: string } };
    expect(data.error.code).toBe("credentials_missing");
  });

  it("returns 405 Method Not Allowed on non-GET", async () => {
    const req = new Request("http://localhost/api/voice/token", { method: "POST" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/token", mockOptions);

    expect(res.status).toBe(405);
  });
});

describe("GET /api/voice/status", () => {
  it("returns ready status and provider flags when configured", async () => {
    const req = new Request("http://localhost/api/voice/status", { method: "GET" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/status", mockOptions);

    expect(res.status).toBe(200);
    const data = await res.json() as { status: string; hasLiveKit: boolean; hasDeepgram: boolean; hasCartesia: boolean };
    expect(data.status).toBe("ready");
    expect(data.hasLiveKit).toBe(true);
    expect(data.hasDeepgram).toBe(true);
    expect(data.hasCartesia).toBe(true);
  });

  it("returns not_configured when LiveKit is missing", async () => {
    const partialOptions: VoiceBridgeOptions = {
      credentials: {
        deepgramApiKey: "deepgram-key",
      },
      vaultPath: "/nonexistent/vault.json",
    };
    const req = new Request("http://localhost/api/voice/status", { method: "GET" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/status", partialOptions);

    expect(res.status).toBe(200);
    const data = await res.json() as { status: string; hasLiveKit: boolean; hasDeepgram: boolean; hasCartesia: boolean };
    expect(data.status).toBe("not_configured");
    expect(data.hasLiveKit).toBe(false);
    expect(data.hasDeepgram).toBe(true);
    expect(data.hasCartesia).toBe(false);
  });

  it("returns 405 Method Not Allowed on non-GET", async () => {
    const req = new Request("http://localhost/api/voice/status", { method: "POST" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/status", mockOptions);

    expect(res.status).toBe(405);
  });

  it("loads vault.json / master.env automatically including SPARK_ABLITERATED_D2D1_API_KEY if credentials not explicitly passed", async () => {
    // Tests real loading from ~/.config/vault
    const creds = loadVoiceCredentials();
    expect(Boolean(creds.brainApiKey)).toBe(true);

    const req = new Request("http://localhost/api/voice/status", { method: "GET" });
    const res = await handleVoiceBridgeRequest(req, "/api/voice/status");

    expect(res.status).toBe(200);
    const data = await res.json() as {
      status: string;
      hasLiveKit: boolean;
      hasDeepgram: boolean;
      hasCartesia: boolean;
      hasBrain: boolean;
    };
    expect(data.hasLiveKit).toBe(true);
    expect(data.hasBrain).toBe(true);
    expect(data.status).toBe("ready");
  });
});

describe("VoicePipelineManager wiring in voice-bridge", () => {
  it("triggers ensureSession asynchronously on GET /api/voice/token without blocking <50ms response", async () => {
    const joinedRooms: string[] = [];
    let releaseJoin!: () => void;
    const joinGate = new Promise<void>((resolve) => {
      releaseJoin = resolve;
    });

    const fakeManager = {
      ensureSession: async (roomName: string) => {
        joinedRooms.push(roomName);
        await joinGate;
        return {} as never;
      },
      activeRooms: () => joinedRooms,
      disconnectRoom: async () => true,
      stopAll: async () => {},
    } as unknown as VoicePipelineManager;

    const req = new Request("http://localhost/api/voice/token?room=ovis-user", { method: "GET" });
    const start = performance.now();
    const res = await handleVoiceBridgeRequest(req, "/api/voice/token", {
      ...mockOptions,
      pipelineManager: fakeManager,
    });
    const elapsed = performance.now() - start;

    expect(res.status).toBe(200);
    expect(elapsed).toBeLessThan(50);
    expect(joinedRooms).toEqual(["ovis-user"]);
    releaseJoin();
  });

  it("passes optional paneId / pane_id query parameter to ensureSession", async () => {
    const calls: Array<{ roomName: string; activePaneId: string | null | undefined }> = [];

    const fakeManager = {
      ensureSession: async (
        roomName: string,
        _creds: unknown,
        _hooks?: unknown,
        opts?: { activePaneId?: string | null }
      ) => {
        calls.push({ roomName, activePaneId: opts?.activePaneId });
        return {} as never;
      },
      activeRooms: () => [],
      disconnectRoom: async () => true,
      stopAll: async () => {},
    } as unknown as VoicePipelineManager;

    const reqCamel = new Request("http://localhost/api/voice/token?room=r1&paneId=pane-42", { method: "GET" });
    const resCamel = await handleVoiceBridgeRequest(reqCamel, "/api/voice/token", {
      ...mockOptions,
      pipelineManager: fakeManager,
    });
    expect(resCamel.status).toBe(200);

    const reqSnake = new Request("http://localhost/api/voice/token?room=r2&pane_id=pane-99", { method: "GET" });
    const resSnake = await handleVoiceBridgeRequest(reqSnake, "/api/voice/token", {
      ...mockOptions,
      pipelineManager: fakeManager,
    });
    expect(resSnake.status).toBe(200);

    expect(calls).toEqual([
      { roomName: "r1", activePaneId: "pane-42" },
      { roomName: "r2", activePaneId: "pane-99" },
    ]);
  });

  it("handles POST /api/voice/disconnect for a specific room or all rooms", async () => {
    const disconnectedRooms: string[] = [];
    let stoppedAll = false;

    const fakeManager = {
      activeRooms: () => ["ovis-user"],
      disconnectRoom: async (roomName: string) => {
        disconnectedRooms.push(roomName);
        return true;
      },
      stopAll: async () => {
        stoppedAll = true;
      },
    } as unknown as VoicePipelineManager;

    const reqRoom = new Request("http://localhost/api/voice/disconnect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomName: "ovis-user" }),
    });
    const resRoom = await handleVoiceBridgeRequest(reqRoom, "/api/voice/disconnect", {
      pipelineManager: fakeManager,
    });
    expect(resRoom.status).toBe(200);
    expect(disconnectedRooms).toEqual(["ovis-user"]);

    const reqAll = new Request("http://localhost/api/voice/disconnect", { method: "POST" });
    const resAll = await handleVoiceBridgeRequest(reqAll, "/api/voice/disconnect", {
      pipelineManager: fakeManager,
    });
    expect(resAll.status).toBe(200);
    expect(stoppedAll).toBe(true);

    const reqGet = new Request("http://localhost/api/voice/disconnect", { method: "GET" });
    const resGet = await handleVoiceBridgeRequest(reqGet, "/api/voice/disconnect", {
      pipelineManager: fakeManager,
    });
    expect(resGet.status).toBe(405);
  });

  it("handles GET /api/voice/history returning turn records and logs", async () => {
    const mockHistory = [
      {
        timestamp: "2026-11-28T13:00:00.000Z",
        roomName: "room-1",
        role: "user" as const,
        text: "Run git status",
      },
      {
        timestamp: "2026-11-28T13:00:01.000Z",
        roomName: "room-1",
        role: "assistant" as const,
        text: "Checking git status now.",
      },
    ];

    const fakeManager = {
      activeRooms: () => ["room-1"],
      getVoiceHistory: (room?: string) => (room ? mockHistory.filter((h) => h.roomName === room) : mockHistory),
    } as unknown as VoicePipelineManager;

    const reqJson = new Request("http://localhost/api/voice/history", { method: "GET" });
    const resJson = await handleVoiceBridgeRequest(reqJson, "/api/voice/history", {
      pipelineManager: fakeManager,
    });
    expect(resJson.status).toBe(200);
    const json = (await resJson.json()) as { activeRooms: string[]; history: typeof mockHistory; logPath: string };
    expect(json.activeRooms).toEqual(["room-1"]);
    expect(json.history).toHaveLength(2);
    expect(json.history[0]?.role).toBe("user");
    expect(json.logPath).toBeDefined();

    const reqText = new Request("http://localhost/api/voice/history?format=text", { method: "GET" });
    const resText = await handleVoiceBridgeRequest(reqText, "/api/voice/history", {
      pipelineManager: fakeManager,
    });
    expect(resText.status).toBe(200);
    expect(resText.headers.get("content-type")).toContain("text/plain");

    const reqPost = new Request("http://localhost/api/voice/history", { method: "POST" });
    const resPost = await handleVoiceBridgeRequest(reqPost, "/api/voice/history", {
      pipelineManager: fakeManager,
    });
    expect(resPost.status).toBe(405);
  });

  it("handles POST /api/voice/simulate to test text injection turns", async () => {
    let capturedRoom = "";
    let capturedText = "";
    let capturedOptions: unknown = null;

    const fakeManager = {
      simulateTurn: async (
        roomName: string,
        userText: string,
        _creds: unknown,
        opts?: unknown
      ) => {
        capturedRoom = roomName;
        capturedText = userText;
        capturedOptions = opts;
        return {
          ok: true,
          userText,
          replyText: "Claude is currently idle.",
          toolCalls: [{ id: "call_1", name: "getPaneContext", arguments: { paneId: "p1" } }],
          toolResults: [{ name: "getPaneContext", result: { ok: true } }],
          skipped: false,
          wordCount: 4,
          metrics: { ttftMs: 320, totalMs: 850 },
        };
      },
    } as unknown as VoicePipelineManager;

    const reqMissing = new Request("http://localhost/api/voice/simulate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "" }),
    });
    const resMissing = await handleVoiceBridgeRequest(reqMissing, "/api/voice/simulate", {
      pipelineManager: fakeManager,
    });
    expect(resMissing.status).toBe(400);

    const reqValid = new Request("http://localhost/api/voice/simulate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "What is Claude doing?", room: "test-sim-room", paneId: "p1" }),
    });
    const resValid = await handleVoiceBridgeRequest(reqValid, "/api/voice/simulate", {
      pipelineManager: fakeManager,
    });
    expect(resValid.status).toBe(200);
    const json = (await resValid.json()) as { ok: boolean; replyText: string; wordCount: number; metrics: { ttftMs: number } };
    expect(json.ok).toBe(true);
    expect(json.replyText).toBe("Claude is currently idle.");
    expect(json.wordCount).toBe(4);
    expect(json.metrics.ttftMs).toBe(320);
    expect(capturedRoom).toBe("test-sim-room");
    expect(capturedText).toBe("What is Claude doing?");
    expect(capturedOptions).toEqual({ activePaneId: "p1", speakTts: false });
  });
});
