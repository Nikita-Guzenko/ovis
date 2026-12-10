import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleVoiceBridgeRequest } from "./voice-bridge.ts";
import {
  buildRichDynamicTools,
  CODEX_LIVE_AGENT_NAME,
  CodexLiveVoiceManager,
  DEFAULT_CODEX_LIVE_EFFORT,
  DEFAULT_CODEX_LIVE_MODEL,
  DEFAULT_CODEX_LIVE_VOICE,
  type CodexLiveClientEvent,
  type CodexRpcClientLike,
  type CodexRpcNotification,
  type CodexRpcServerRequest,
} from "./voice-codex-live.ts";
import { formatToolResultForLog, readRecentVoiceLogs, resolveVoiceLogPath } from "./voice-pipeline.ts";

class MockCodexRpcClient implements CodexRpcClientLike {
  alive = false;
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly responses: Array<{ id: number | string; result?: unknown; error?: { code: number; message: string } }> = [];
  private notifListeners = new Set<(n: CodexRpcNotification) => void>();
  private reqListeners = new Set<(r: CodexRpcServerRequest) => void>();
  private exitListeners = new Set<() => void>();
  private threadSeq = 0;

  async start(): Promise<void> {
    this.alive = true;
  }

  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.requests.push({ method, params });

    if (method === "initialize") {
      queueMicrotask(() => {
        this.emitNotification({
          method: "account/updated",
          params: { authMode: "chatgpt", planType: "prolite", reason: "workspaceRoutingReady" },
        });
      });
      return { userAgent: "mock-codex/0.174.0" } as T;
    }

    if (method === "config/read") {
      return { config: { mcp_servers: { exa: {}, linear: {} } } } as T;
    }

    if (method === "account/voiceSettings/read") {
      return {
        selected: "maple",
        voices: [
          { voice: "maple", name: "Maple" },
          { voice: "fathom", name: "Arbor" },
          { voice: "ember", name: "Ember" },
          { voice: "cove", name: "Cove" },
        ],
      } as T;
    }

    if (method === "account/voiceSettings/write") {
      return {} as T;
    }

    if (method === "thread/start") {
      this.threadSeq += 1;
      const cfg = (params.config ?? {}) as Record<string, unknown>;
      return {
        thread: { id: `thr-${this.threadSeq}` },
        reasoningEffort: typeof cfg.model_reasoning_effort === "string" ? cfg.model_reasoning_effort : "high",
      } as T;
    }

    if (method === "thread/realtime/start") {
      const threadId = String(params.threadId ?? "");
      queueMicrotask(() => {
        this.emitNotification({
          method: "thread/realtime/started",
          params: { threadId, realtimeSessionId: `rt-${threadId}`, version: "v3" },
        });
        this.emitNotification({
          method: "thread/realtime/sdp",
          params: { threadId, sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\na=ice-lite\r\n" },
        });
      });
      return {} as T;
    }

    return {} as T;
  }

  respond(id: number | string, result: unknown): void {
    this.responses.push({ id, result });
  }

  respondError(id: number | string, error: { code: number; message: string }): void {
    this.responses.push({ id, error });
  }

  emitNotification(n: CodexRpcNotification): void {
    for (const l of this.notifListeners) l(n);
  }

  emitServerRequest(r: CodexRpcServerRequest): void {
    for (const l of this.reqListeners) l(r);
  }

  onNotification(listener: (n: CodexRpcNotification) => void): () => void {
    this.notifListeners.add(listener);
    return () => { this.notifListeners.delete(listener); };
  }

  onRequest(listener: (r: CodexRpcServerRequest) => void): () => void {
    this.reqListeners.add(listener);
    return () => { this.reqListeners.delete(listener); };
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  close(): void {
    this.alive = false;
    for (const l of this.exitListeners) l();
  }
}

const SAMPLE_OFFER_SDP = "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

describe("CodexLiveVoiceManager (ChatGPT subscription WebRTC v3)", () => {
  it("registers all 9 Rich Chief-of-Staff dynamic tools under namespace 'rich' without skip_turn and defaults to British male voice 'arbor'", () => {
    expect(CODEX_LIVE_AGENT_NAME).toBe("Rich");
    expect(DEFAULT_CODEX_LIVE_VOICE).toBe("arbor");
    const namespaces = buildRichDynamicTools();
    expect(namespaces).toHaveLength(1);
    expect(namespaces[0]?.name).toBe("rich");
    const toolNames = namespaces[0]!.tools.map((t) => t.name);
    expect(toolNames).toContain("getPortfolioSnapshot");
    expect(toolNames).toContain("sendMessageToSession");
    expect(toolNames).toContain("spawnProjectSession");
    expect(toolNames).toContain("managePane");
    expect(toolNames).toContain("manageTasks");
    expect(toolNames).toContain("getPaneContext");
    expect(toolNames).toContain("listPanes");
    expect(toolNames).toContain("switchActivePane");
    expect(toolNames).toContain("processPermissionRequest");
    expect(toolNames).not.toContain("skip_turn");
  });

  it("starts a WebRTC v3 session on gpt-6-luna/low, routes dynamic tool calls, broadcasts proactive updates, and carries over history across reconnects", async () => {
    const prevLogFlag = process.env.OVIS_DISABLE_VOICE_LOG;
    process.env.OVIS_DISABLE_VOICE_LOG = "1";
    const mockRpc = new MockCodexRpcClient();
    const invokedTools: Array<{ name: string; args: Record<string, unknown>; paneId: string | null }> = [];

    const manager = new CodexLiveVoiceManager({
      createRpcClient: () => mockRpc,
      onToolCall: async (tc, ctx) => {
        invokedTools.push({ name: tc.name, args: tc.arguments, paneId: ctx.activePaneId });
        return { ok: true, summary: "Backend live at $50/day. AGY 88%." };
      },
    });

    try {
      const started = await manager.startSession({ sdp: SAMPLE_OFFER_SDP, paneId: "w1:p2" });
      expect(started.sessionId).toMatch(/^codex-live-/);
      expect(started.sdp).toContain("a=ice-lite");
      expect(started.voice).toBe("arbor");
      expect(started.model).toBe(DEFAULT_CODEX_LIVE_MODEL);
      expect(started.planType).toBe("prolite");

      // Verify account/voiceSettings/write actually switched from maple -> fathom (Arbor)
      const voiceWriteReq = mockRpc.requests.find((r) => r.method === "account/voiceSettings/write");
      expect(voiceWriteReq?.params).toEqual({ voice: "fathom" });
      expect(manager.getStatus().accountVoice).toEqual({ id: "fathom", name: "Arbor" });

      // Verify thread/start disabled all MCPs and pinned fastest model + config.model_reasoning_effort=low
      const threadStartReq = mockRpc.requests.find((r) => r.method === "thread/start");
      expect(threadStartReq?.params.model).toBe(DEFAULT_CODEX_LIVE_MODEL);
      expect(threadStartReq?.params.effort).toBeUndefined();
      expect((threadStartReq?.params.config as any)?.model_reasoning_effort).toBe(DEFAULT_CODEX_LIVE_EFFORT);
      expect(started.effort).toBe(DEFAULT_CODEX_LIVE_EFFORT);
      expect(threadStartReq?.params.ephemeral).toBe(true);
      expect((threadStartReq?.params.config as any)?.mcp_servers).toEqual({
        exa: { enabled: false },
        linear: { enabled: false },
      });

      const rtStartReq = mockRpc.requests.find((r) => r.method === "thread/realtime/start");
      expect(rtStartReq?.params.version).toBe("v3");
      expect((rtStartReq?.params.transport as any)?.type).toBe("webrtc");
      expect(String((rtStartReq?.params.transport as any)?.sdp ?? "").endsWith("\r\n")).toBe(true);
      expect(rtStartReq?.params.includeStartupContext).toBe(false);
      expect(rtStartReq?.params.delegationAckFiller).toBe(false);

      // Subscribe to SSE client events
      const events: CodexLiveClientEvent[] = [];
      const unsub = manager.subscribeEvents(started.sessionId, (e) => events.push(e));
      expect(unsub).not.toBeNull();

      // Simulate user transcript -> dynamic tool call -> assistant transcript
      mockRpc.emitNotification({
        method: "thread/realtime/transcript/done",
        params: { threadId: "thr-1", role: "user", text: "Check Backend status" },
      });
      mockRpc.emitServerRequest({
        id: 99,
        method: "item/tool/call",
        params: {
          threadId: "thr-1",
          turnId: "turn-1",
          callId: "call-1",
          namespace: "rich",
          tool: "getPaneContext",
          arguments: { paneId: "Backend" },
        },
      });
      await Bun.sleep(10);

      expect(invokedTools).toEqual([{ name: "getPaneContext", args: { paneId: "Backend" }, paneId: "w1:p2" }]);
      expect(mockRpc.responses).toHaveLength(1);
      expect((mockRpc.responses[0]?.result as any)?.success).toBe(true);
      expect((mockRpc.responses[0]?.result as any)?.contentItems?.[0]?.text).toContain("Backend live at $50/day");
      expect(events.some((e) => e.type === "tool_call" && e.name === "getPaneContext")).toBe(true);

      // Anti-spin-poll guard: 2nd read runs, 3rd rapid read on same pane is throttled without hitting VoiceTools
      mockRpc.emitServerRequest({
        id: 100,
        method: "item/tool/call",
        params: { threadId: "thr-1", turnId: "turn-1", callId: "call-2", namespace: "rich", tool: "getPaneContext", arguments: { paneId: "Backend" } },
      });
      await Bun.sleep(10);
      mockRpc.emitServerRequest({
        id: 101,
        method: "item/tool/call",
        params: { threadId: "thr-1", turnId: "turn-1", callId: "call-3", namespace: "rich", tool: "getPaneContext", arguments: { paneId: "Backend" } },
      });
      await Bun.sleep(10);
      expect(invokedTools).toHaveLength(2);
      expect((mockRpc.responses[2]?.result as any)?.contentItems?.[0]?.text).toContain("throttled");

      mockRpc.emitNotification({
        method: "thread/realtime/transcript/done",
        params: { threadId: "thr-1", role: "assistant", text: "Backend is live at $50 a day." },
      });

      // Proactive background alert pushes into the active Codex Live thread
      await manager.broadcastContextualUpdate("Frontend finished PR #275.", "w1:p1");
      const proactiveReq = mockRpc.requests.find(
        (r) => r.method === "thread/realtime/appendText" && String(r.params.text ?? "").includes("Frontend finished PR #275")
      );
      expect(proactiveReq).toBeDefined();

      // Stop session 1 -> start session 2 -> verify structured assistant carryover digest (never ends on user turn)
      await manager.stopSession(started.sessionId);
      const started2 = await manager.startSession({ sdp: SAMPLE_OFFER_SDP });
      const rtStart2 = mockRpc.requests.filter((r) => r.method === "thread/realtime/start")[1];
      const initialItems = (rtStart2?.params.initialItems ?? []) as Array<{ role: string; text: string }>;
      expect(initialItems).toHaveLength(1);
      expect(initialItems[0]?.role).toBe("assistant");
      expect(initialItems[0]?.text).toContain("stay silent until the user speaks");
      expect(initialItems[0]?.text).toContain("match the user's current spoken language");
      expect(initialItems[0]?.text).toContain("Check Backend status");
      expect(initialItems[0]?.text).toContain("Backend is live at $50 a day.");

      await manager.stopSession(started2.sessionId);
    } finally {
      await manager.stopAll();
      if (prevLogFlag === undefined) delete process.env.OVIS_DISABLE_VOICE_LOG;
      else process.env.OVIS_DISABLE_VOICE_LOG = prevLogFlag;
    }
  });

  it("exposes /api/voice/status, /api/voice/codex-live/start, /events SSE, /pane, and /stop cleanly via handleVoiceBridgeRequest", async () => {
    const prevLogFlag = process.env.OVIS_DISABLE_VOICE_LOG;
    process.env.OVIS_DISABLE_VOICE_LOG = "1";
    const mockRpc = new MockCodexRpcClient();
    const manager = new CodexLiveVoiceManager({ createRpcClient: () => mockRpc });

    try {
      // Status advertises codex-live as defaultEngine even without LiveKit keys
      const statusRes = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/status"),
        "/api/voice/status",
        { credentials: {}, codexLiveManager: manager }
      );
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as Record<string, any>;
      expect(statusJson.status).toBe("ready");
      expect(statusJson.agentName).toBe("Rich");
      expect(statusJson.defaultEngine).toBe("codex-live");
      expect(statusJson.hasCodexLive).toBe(true);
      expect(statusJson.codexLive.agentName).toBe("Rich");
      expect(statusJson.codexLive.defaultVoice).toBe("arbor");

      // Start session via HTTP
      const startRes = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sdp: SAMPLE_OFFER_SDP, voice: "cove", paneId: "w1:p4" }),
        }),
        "/api/voice/codex-live/start",
        { codexLiveManager: manager }
      );
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { sessionId: string; sdp: string; voice: string };
      expect(started.voice).toBe("cove");
      expect(started.sdp).toContain("v=0");

      // Update active pane
      const paneRes = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/pane", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: started.sessionId, paneId: "w1:p9" }),
        }),
        "/api/voice/codex-live/pane",
        { codexLiveManager: manager }
      );
      expect(paneRes.status).toBe(200);

      // Open SSE stream, push a transcript, verify SSE chunk arrives
      const sseRes = await handleVoiceBridgeRequest(
        new Request(`http://localhost/api/voice/codex-live/events?sessionId=${encodeURIComponent(started.sessionId)}`),
        "/api/voice/codex-live/events",
        { codexLiveManager: manager }
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      expect(firstChunk).toContain(`connected ${started.sessionId}`);

      mockRpc.emitNotification({
        method: "thread/realtime/transcript/done",
        params: { threadId: "thr-1", role: "assistant", text: "All green." },
      });
      const secondChunk = new TextDecoder().decode((await reader.read()).value);
      expect(secondChunk).toContain("All green.");
      await reader.cancel();

      // Stop session via HTTP
      const stopRes = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: started.sessionId }),
        }),
        "/api/voice/codex-live/stop",
        { codexLiveManager: manager }
      );
      expect(stopRes.status).toBe(200);
      expect(((await stopRes.json()) as any).stopped).toBe(true);
    } finally {
      await manager.stopAll();
      if (prevLogFlag === undefined) delete process.env.OVIS_DISABLE_VOICE_LOG;
      else process.env.OVIS_DISABLE_VOICE_LOG = prevLogFlag;
    }
  });

  it("isolates test logs by default, logs PROACTIVE + TOOL_RESULT when OVIS_VOICE_LOG_PATH is set, and notifies onActivePaneChange", async () => {
    const prevDisable = process.env.OVIS_DISABLE_VOICE_LOG;
    const prevLogPath = process.env.OVIS_VOICE_LOG_PATH;
    delete process.env.OVIS_DISABLE_VOICE_LOG;
    delete process.env.OVIS_VOICE_LOG_PATH;

    // By default under bun test, resolveVoiceLogPath() returns null so live voice-conversation.log is never polluted.
    expect(resolveVoiceLogPath()).toBeNull();

    const tempDir = mkdtempSync(join(tmpdir(), "ovis-voice-log-test-"));
    const tempLog = join(tempDir, "voice.log");
    process.env.OVIS_VOICE_LOG_PATH = tempLog;

    const mockRpc = new MockCodexRpcClient();
    const watchedPanes: Array<string | null> = [];
    const manager = new CodexLiveVoiceManager({
      createRpcClient: () => mockRpc,
      onActivePaneChange: (paneId) => watchedPanes.push(paneId),
      onToolCall: async () => ({ ok: true, status: "done", tabName: "Seo engine", message: "Zero paid tools strictly required." }),
    });

    try {
      const started = await manager.startSession({ sdp: SAMPLE_OFFER_SDP, paneId: "w7G:pM1" });
      expect(watchedPanes).toEqual(["w7G:pM1"]);

      manager.setActivePane(started.sessionId, "w7G:pM4");
      expect(watchedPanes).toEqual(["w7G:pM1", "w7G:pM4"]);

      // Trigger a dynamic tool call -> logs TOOL and compact TOOL_RESULT
      mockRpc.emitServerRequest({
        id: 201,
        method: "item/tool/call",
        params: {
          threadId: "thr-1",
          turnId: "turn-1",
          callId: "call-201",
          namespace: "rich",
          tool: "getPaneContext",
          arguments: { paneId: "Seo engine" },
        },
      });
      await Bun.sleep(10); // fixed wait: let async mock RPC request handler finish logging TOOL_RESULT
      await manager.broadcastContextualUpdate(
        'Update from "Seo engine" (agy): Strictly required: none [truncated — call getPaneContext for full output]',
        "w7G:pM1",
        { paneId: "w7G:pM1", tabName: "Seo engine", kind: "completion", truncated: true }
      );

      const proactiveReq = mockRpc.requests.find(
        (r) => r.method === "thread/realtime/appendText" && String(r.params.text ?? "").includes("Seo engine")
      );
      expect(String(proactiveReq?.params.text ?? "")).toContain('ALWAYS name "Seo engine" explicitly');
      expect(String(proactiveReq?.params.text ?? "")).toContain("[truncated]");

      const written = readFileSync(tempLog, "utf8");
      expect(written).toContain("TOOL_RESULT:");
      expect(written).toContain('"tool":"getPaneContext"');
      expect(written).toContain("PROACTIVE:");
      expect(written).toContain('[pane=w7G:pM1 tab="Seo engine" kind=completion truncated=true]');
      expect(readRecentVoiceLogs(10).length).toBeGreaterThanOrEqual(3);

      // Verify carryover ignores PROACTIVE / TOOL_RESULT records (keeps only user/assistant turns)
      await manager.stopSession(started.sessionId);
      const started2 = await manager.startSession({ sdp: SAMPLE_OFFER_SDP });
      const rtStart2 = mockRpc.requests.filter((r) => r.method === "thread/realtime/start")[1];
      expect(rtStart2?.params.initialItems).toBeUndefined();
      await manager.stopSession(started2.sessionId);
    } finally {
      await manager.stopAll();
      rmSync(tempDir, { recursive: true, force: true });
      if (prevDisable === undefined) delete process.env.OVIS_DISABLE_VOICE_LOG;
      else process.env.OVIS_DISABLE_VOICE_LOG = prevDisable;
      if (prevLogPath === undefined) delete process.env.OVIS_VOICE_LOG_PATH;
      else process.env.OVIS_VOICE_LOG_PATH = prevLogPath;
    }
  });

  it("propagates logical tool ok=false as DynamicToolResult success=false, logs SESSION_START/CLOSE + durationMs + CLIENT_EVENT, and flags interrupted trailing commands in carryover", async () => {
    const prevDisable = process.env.OVIS_DISABLE_VOICE_LOG;
    const prevLogPath = process.env.OVIS_VOICE_LOG_PATH;
    delete process.env.OVIS_DISABLE_VOICE_LOG;
    const tempDir = mkdtempSync(join(tmpdir(), "ovis-voice-obs-test-"));
    const tempLog = join(tempDir, "voice.log");
    process.env.OVIS_VOICE_LOG_PATH = tempLog;

    const mockRpc = new MockCodexRpcClient();
    const manager = new CodexLiveVoiceManager({
      createRpcClient: () => mockRpc,
      onToolCall: async (tc) => {
        if (tc.name === "sendMessageToSession") {
          return { ok: false, error: "pane_not_found", message: 'No open session matched "wa".' };
        }
        return { ok: true, status: "done", delivered: false, tabName: "OLX mic hunt" };
      },
    });

    try {
      const started = await manager.startSession({ sdp: SAMPLE_OFFER_SDP, paneId: "w7G:pM1" });

      // 1. Logical tool failure returns success: false to Codex app-server
      mockRpc.emitServerRequest({
        id: 301,
        method: "item/tool/call",
        params: {
          threadId: "thr-1",
          turnId: "turn-1",
          callId: "call-301",
          namespace: "rich",
          tool: "sendMessageToSession",
          arguments: { paneId: "wa", message: "proxy up" },
        },
      });
      await Bun.sleep(10); // fixed wait: let async mock RPC request handler finish logging TOOL_RESULT
      expect((mockRpc.responses[0]?.result as any)?.success).toBe(false);
      mockRpc.emitNotification({
        method: "thread/realtime/transcript/done",
        params: { threadId: "thr-1", role: "assistant", text: "No open session matched wa." },
      });

      // Oversized telemetry body (>4 KiB) rejected with 413
      const hugeTelemetry = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/telemetry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: started.sessionId, kind: "webrtc_state", detail: "x".repeat(5000) }),
        }),
        "/api/voice/codex-live/telemetry",
        { codexLiveManager: manager }
      );
      expect(hugeTelemetry.status).toBe(413);

      // Long spawn failure payload still formats as valid parseable JSON for rich-trace
      const formattedLong = formatToolResultForLog(
        "spawnProjectSession",
        {
          ok: true,
          status: "started_not_ready",
          delivered: false,
          reused: false,
          paneId: "w7G:pMM",
          tabName: "OLX Florianópolis studios",
          resolvedFrom: "explicit",
          message: "Started fresh agy session \"OLX Florianópolis studios\", but it did not become ready for input within 12s so your task was not delivered yet. Ask me to send it once ready.",
        },
        { durationMs: 12015, activePaneId: "w7G:pM1" }
      );
      const reparsed = JSON.parse(formattedLong) as Record<string, unknown>;
      expect(reparsed.tool).toBe("spawnProjectSession");
      expect(reparsed.delivered).toBe(false);
      expect(reparsed.status).toBe("started_not_ready");
      expect(reparsed.durationMs).toBe(12015);

      // 2. Client telemetry endpoint validates and logs CLIENT_EVENT
      const badTelemetry = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/telemetry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: started.sessionId, kind: "bogus_kind" }),
        }),
        "/api/voice/codex-live/telemetry",
        { codexLiveManager: manager }
      );
      expect(badTelemetry.status).toBe(400);

      const goodTelemetry = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/telemetry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId: started.sessionId,
            kind: "webrtc_state",
            state: "failed",
            visibility: "hidden",
            online: true,
          }),
        }),
        "/api/voice/codex-live/telemetry",
        { codexLiveManager: manager }
      );
      expect(goodTelemetry.status).toBe(200);

      // 3. Simulate a cut-off user command followed only by "Mm-hmm." and disconnect
      mockRpc.emitNotification({
        method: "thread/realtime/transcript/done",
        params: { threadId: "thr-1", role: "user", text: "Also tell OLX agent to find a USB-C microphone" },
      });
      mockRpc.emitNotification({
        method: "thread/realtime/transcript/done",
        params: { threadId: "thr-1", role: "assistant", text: "Mm-hmm." },
      });

      await manager.stopSession(started.sessionId);

      // Late client telemetry beacon right after session close is still recorded
      const lateTelemetry = await handleVoiceBridgeRequest(
        new Request("http://localhost/api/voice/codex-live/telemetry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: started.sessionId, kind: "mic_ended", state: "ended" }),
        }),
        "/api/voice/codex-live/telemetry",
        { codexLiveManager: manager }
      );
      expect(lateTelemetry.status).toBe(200);

      // Exceeding per-session telemetry quota returns 429 (not 404)
      let rateLimitedStatus = 200;
      for (let i = 0; i < 32; i += 1) {
        const resp = await handleVoiceBridgeRequest(
          new Request("http://localhost/api/voice/codex-live/telemetry", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: started.sessionId, kind: "ice_state", state: "disconnected" }),
          }),
          "/api/voice/codex-live/telemetry",
          { codexLiveManager: manager }
        );
        rateLimitedStatus = resp.status;
        if (rateLimitedStatus === 429) break;
      }
      expect(rateLimitedStatus).toBe(429);

      // 4. Reconnect -> carryover flags the interrupted command as NOT executed
      const started2 = await manager.startSession({ sdp: SAMPLE_OFFER_SDP });
      const rtStart2 = mockRpc.requests.filter((r) => r.method === "thread/realtime/start")[1];
      const initialItems = (rtStart2?.params.initialItems ?? []) as Array<{ role: string; text: string }>;
      expect(initialItems).toHaveLength(1);
      expect(initialItems[0]?.role).toBe("assistant");
      expect(initialItems[0]?.text).toContain("[Interrupted before disconnect — NOT executed]: Also tell OLX agent to find a USB-C microphone");
      await manager.stopSession(started2.sessionId);

      const written = readFileSync(tempLog, "utf8");
      expect(written).toContain("SYSTEM: SESSION_START ");
      expect(written).toContain('"effectiveEffort":"low"');
      expect(written).toContain('"delegationAckFiller":false');
      expect(written).toContain("SYSTEM: SESSION_CLOSE ");
      expect(written).toContain("SYSTEM: CLIENT_EVENT ");
      expect(written).toContain('"kind":"webrtc_state"');
      expect(written).toContain('"kind":"mic_ended"');
      expect(written).toContain('"durationMs":');
      expect(written).toContain('"error":"pane_not_found"');
    } finally {
      await manager.stopAll();
      rmSync(tempDir, { recursive: true, force: true });
      if (prevDisable === undefined) delete process.env.OVIS_DISABLE_VOICE_LOG;
      else process.env.OVIS_DISABLE_VOICE_LOG = prevDisable;
      if (prevLogPath === undefined) delete process.env.OVIS_VOICE_LOG_PATH;
      else process.env.OVIS_VOICE_LOG_PATH = prevLogPath;
    }
  });
});
