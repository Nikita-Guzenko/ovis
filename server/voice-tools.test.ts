import { EventEmitter } from "node:events";
import { describe, expect, it } from "bun:test";
import { AudioFrame, type RemoteTrack } from "@livekit/rtc-node";
import type { InteractivePrompt, SessionSnapshot } from "../shared/protocol.ts";
import type { VoiceCredentials } from "./voice-bridge.ts";
import {
  TTS_SAMPLES_PER_FRAME,
  VoicePipelineManager,
  VoicePipelineSession,
  type AudioSourceLike,
  type RoomLike,
  type SttClient,
  type SttTranscriptEvent,
  type TtsClient,
  type VoiceBrainClient,
  type VoiceBrainMessage,
  type VoiceBrainResponse,
} from "./voice-pipeline.ts";
import {
  CLICKUP_CRM_LEADS_LIST_ID,
  CLICKUP_PERSONAL_TASKS_LIST_ID,
  resolvePaneInfo,
  resolveProjectMapping,
  VoiceToolsService,
} from "./voice-tools.ts";

function makePane(
  paneId: string,
  options: { focused?: boolean; agent?: string | null; status?: string } = {}
) {
  return {
    pane_id: paneId,
    workspace_id: "ws-1",
    tab_id: "tab-1",
    terminal_id: `term-${paneId}`,
    focused: options.focused ?? false,
    agent: options.agent ?? "claude",
    agent_status: (options.status ?? "idle") as "idle",
    revision: 1,
  };
}

function makeSnapshot(panes: ReturnType<typeof makePane>[]): SessionSnapshot {
  return {
    workspaces: [],
    tabs: [],
    panes,
    agents: [],
  } as unknown as SessionSnapshot;
}

function makePrompt(
  id: string,
  options: Array<{ label: string; description?: string | null }>,
  overrides: Partial<InteractivePrompt> = {}
): InteractivePrompt {
  return {
    id,
    agent: "claude",
    kind: "approval",
    title: "Allow file write?",
    question: "Write changes to src/app.ts?",
    body: null,
    options: options.map((opt) => ({ label: opt.label, description: opt.description ?? null })),
    multi_select: false,
    custom_option_index: null,
    ...overrides,
  };
}

function makePcm16Bytes(sampleCount: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(sampleCount * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < sampleCount; i++) {
    view[i] = i % 2 === 0 ? 900 : -900;
  }
  return new Uint8Array(buf);
}

class MockRoom extends EventEmitter implements RoomLike {
  remoteParticipants = new Map<string, unknown>();
  localParticipant = {
    publishTrack: async () => ({}),
    publishData: async () => {},
  };
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
}

class MockAudioSource implements AudioSourceLike {
  capturedFrames: AudioFrame[] = [];
  constructor(readonly sampleRate: number, readonly numChannels: number) {}
  clearQueue(): void {}
  async captureFrame(frame: AudioFrame): Promise<void> {
    this.capturedFrames.push(frame);
  }
  async close(): Promise<void> {}
}

class MockSttClient implements SttClient {
  onSpeechStarted?: () => void;
  onTranscript?: (event: SttTranscriptEvent) => void;
  onUtteranceEnd?: () => void;
  onError?: (err: Error) => void;
  async connect(): Promise<void> {}
  sendAudio(): void {}
  close(): void {}
}

const TEST_CREDS: VoiceCredentials = {
  livekitApiKey: "LIVEKIT_TEST_KEY",
  livekitApiSecret: "livekit-test-secret-placeholder",
  livekitUrl: "wss://example.livekit.cloud",
  deepgramApiKey: "dg-key",
  brainApiKey: "spark-key",
  cartesiaApiKey: "cart-key",
};

describe("VoiceToolsService (Step 3)", () => {
  describe("sendMessageToSession", () => {
    it("targets explicit args.paneId first, then context.activePaneId, then focused/first pane", async () => {
      const delivered: Array<{ paneId: string; text: string; payload: string }> = [];
      const serializedPanes: string[] = [];

      const service = new VoiceToolsService({
        sessionSnapshot: async () =>
          makeSnapshot([
            makePane("pane-1", { focused: false }),
            makePane("pane-focused", { focused: true }),
          ]),
        serialize: async (paneId, task) => {
          serializedPanes.push(paneId);
          return task();
        },
        submitText: async (paneId, text, payload) => {
          delivered.push({ paneId, text, payload });
        },
      });

      const explicitRes = await service.sendMessageToSession(
        { message: "git status", paneId: "pane-explicit" },
        { roomName: "r1", activePaneId: "pane-ctx" }
      );
      expect(explicitRes).toMatchObject({ ok: true, status: "sent", paneId: "pane-explicit" });

      const ctxRes = await service.sendMessageToSession(
        { message: "bun test" },
        { roomName: "r1", activePaneId: "pane-ctx" }
      );
      expect(ctxRes).toMatchObject({ ok: true, status: "sent", paneId: "pane-ctx" });

      const focusedRes = await service.sendMessageToSession(
        { message: "pwd\n" },
        { roomName: "r1", activePaneId: null }
      );
      expect(focusedRes).toMatchObject({ ok: true, status: "sent", paneId: "pane-focused" });

      expect(serializedPanes).toEqual(["pane-explicit", "pane-ctx", "pane-focused"]);
      expect(delivered).toEqual([
        { paneId: "pane-explicit", text: "git status", payload: "git status" },
        { paneId: "pane-ctx", text: "bun test", payload: "bun test" },
        { paneId: "pane-focused", text: "pwd", payload: "pwd" },
      ]);
    });

    it("falls back to first pane when none is focused and uses paneSendText + Enter when submitText is absent", async () => {
      const sentTexts: Array<{ paneId: string; text: string }> = [];
      const sentKeys: Array<{ paneId: string; keys: string[] }> = [];
      const noted: Array<{ paneId: string; text: string }> = [];

      const service = new VoiceToolsService({
        sessionSnapshot: async () =>
          makeSnapshot([makePane("pane-first", { focused: false }), makePane("pane-second", { focused: false })]),
        paneSendText: async (paneId, text) => {
          sentTexts.push({ paneId, text });
        },
        paneSendKeys: async (paneId, keys) => {
          sentKeys.push({ paneId, keys });
        },
        submitDelayMs: 0,
        noteSubmitted: (paneId, text) => {
          noted.push({ paneId, text });
        },
      });

      const start = performance.now();
      const res = await service.sendMessageToSession(
        { message: "ls -la" },
        { roomName: "r1", activePaneId: null }
      );
      const elapsed = performance.now() - start;

      expect(res).toMatchObject({ ok: true, status: "sent", paneId: "pane-first" });
      expect(elapsed).toBeLessThan(100);
      expect(sentTexts).toEqual([{ paneId: "pane-first", text: "ls -la" }]);
      expect(sentKeys).toEqual([{ paneId: "pane-first", keys: ["Enter"] }]);
      expect(noted).toEqual([{ paneId: "pane-first", text: "ls -la" }]);
    });

    it("returns no_active_pane cleanly without throwing when no panes exist", async () => {
      const service = new VoiceToolsService({
        sessionSnapshot: async () => makeSnapshot([]),
      });

      const res = await service.sendMessageToSession(
        { message: "git status" },
        { roomName: "r1", activePaneId: null }
      );

      expect(res).toEqual({
        ok: false,
        error: "no_active_pane",
        message: "No active terminal pane found.",
      });
    });
  });

  describe("processPermissionRequest", () => {
    it("maps allow to Yes/Allow option and deny to No/Deny option", async () => {
      const answers: Array<{ paneId: string; promptId: string; optionIndex: number }> = [];
      const prompt = makePrompt("req-123", [
        { label: "Yes, allow once" },
        { label: "Yes, allow for this session" },
        { label: "No, deny" },
      ]);

      const service = new VoiceToolsService({
        readPrompt: async () => ({ prompt }),
        answerPrompt: async (params) => {
          answers.push({ ...params, optionIndex: params.optionIndex ?? 0 });
          return { ok: true };
        },
      });

      const allowRes = await service.processPermissionRequest(
        { requestId: "req-123", decision: "allow" },
        { roomName: "r1", activePaneId: "pane-1" }
      );
      expect(allowRes).toEqual({
        ok: true,
        status: "done",
        paneId: "pane-1",
        requestId: "req-123",
        optionIndex: 0,
        optionLabel: "Yes, allow once",
      });

      const denyRes = await service.processPermissionRequest(
        { requestId: "req-123", decision: "deny" },
        { roomName: "r1", activePaneId: "pane-1" }
      );
      expect(denyRes).toEqual({
        ok: true,
        status: "done",
        paneId: "pane-1",
        requestId: "req-123",
        optionIndex: 2,
        optionLabel: "No, deny",
      });

      expect(answers).toEqual([
        { paneId: "pane-1", promptId: "req-123", optionIndex: 0 },
        { paneId: "pane-1", promptId: "req-123", optionIndex: 2 },
      ]);
    });

    it("falls back to Option 1 for allow and last option for deny when labels are non-standard", async () => {
      const answers: number[] = [];
      const prompt = makePrompt("req-custom", [
        { label: "First option" },
        { label: "Second option" },
        { label: "Exit menu" },
      ]);

      const service = new VoiceToolsService({
        readPrompt: async () => ({ prompt }),
        answerPrompt: async ({ optionIndex }) => {
          answers.push(optionIndex ?? 0);
          return { ok: true };
        },
      });

      const allowRes = await service.processPermissionRequest(
        { requestId: "req-custom", decision: "allow" },
        { roomName: "r1", activePaneId: "pane-1" }
      );
      const denyRes = await service.processPermissionRequest(
        { requestId: "req-custom", decision: "deny" },
        { roomName: "r1", activePaneId: "pane-1" }
      );

      expect(allowRes.optionIndex).toBe(0);
      expect(denyRes.optionIndex).toBe(2);
      expect(answers).toEqual([0, 2]);
    });

    it("returns prompt_not_found gracefully on invalid or expired requestId", async () => {
      const livePrompt = makePrompt("req-live", [{ label: "Allow" }, { label: "Deny" }]);
      const service = new VoiceToolsService({
        readPrompt: async () => ({ prompt: livePrompt }),
        answerPrompt: async () => ({ ok: true }),
      });

      const wrongIdRes = await service.processPermissionRequest(
        { requestId: "req-expired", decision: "allow" },
        { roomName: "r1", activePaneId: "pane-1" }
      );
      expect(wrongIdRes.ok).toBe(false);
      expect(wrongIdRes.error).toBe("prompt_not_found");

      const emptyIdRes = await service.processPermissionRequest(
        { requestId: "", decision: "allow" },
        { roomName: "r1", activePaneId: "pane-1" }
      );
      expect(emptyIdRes.ok).toBe(false);
      expect(emptyIdRes.error).toBe("prompt_not_found");
    });
  });

  describe("proactive pane context updates", () => {
    it("broadcasts concise completion summary (< 400 chars) on working -> done and working -> idle", async () => {
      const broadcasts: Array<{ summary: string; paneId?: string }> = [];
      const longReply = "Working tree is clean on branch main. ".repeat(20);

      const service = new VoiceToolsService({
        voicePipeline: {
          broadcastContextualUpdate: async (summary, paneId) => {
            broadcasts.push({ summary, paneId });
          },
        },
        getConversation: async () => ({
          turns: [
            { role: "user", ts: null, parts: [{ kind: "text", text: "Check git status" }] },
            {
              role: "assistant",
              ts: null,
              parts: [{ kind: "text", text: longReply, phase: "final_answer" }],
            },
          ],
        }),
      });

      service.watchPane("pane-1");
      await service.handlePaneStatusChange({
        paneId: "pane-1",
        status: "done",
        agent: "codex",
        previousStatus: "working",
      });

      expect(broadcasts.length).toBe(1);
      expect(broadcasts[0]!.paneId).toBe("pane-1");
      expect(broadcasts[0]!.summary).toContain("Working tree is clean on branch main.");
      expect(broadcasts[0]!.summary).toContain("[truncated — call getPaneContext for full output]");
      expect(broadcasts[0]!.summary.length).toBeLessThanOrEqual(400);

      // Also test working -> idle with screen fallback when conversation is unavailable
      const fallbackService = new VoiceToolsService({
        voicePipeline: {
          broadcastContextualUpdate: async (summary, paneId) => {
            broadcasts.push({ summary, paneId });
          },
        },
        getConversation: async () => {
          throw new Error("transcript unavailable");
        },
        paneReadText: async () => "Running tests...\n14 tests passed cleanly.",
      });

      fallbackService.watchPane("pane-2");
      await fallbackService.handlePaneStatusChange({
        paneId: "pane-2",
        status: "idle",
        agent: "claude",
        previousStatus: "working",
      });

      expect(broadcasts.length).toBe(2);
      expect(broadcasts[1]!.paneId).toBe("pane-2");
      expect(broadcasts[1]!.summary).toContain("14 tests passed cleanly.");
      expect(broadcasts[1]!.summary).not.toContain("[truncated");
      expect(broadcasts[1]!.summary.length).toBeLessThanOrEqual(400);
    });

    it("scopes unsolicited completions to watched panes by default while preserving workspace-wide blocked prompts", async () => {
      const broadcasts: Array<{ summary: string; paneId?: string; meta?: unknown }> = [];
      const service = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [
            { tab_id: "t-tya", workspace_id: "w7G", label: "tya-258", focused: false },
            { tab_id: "t-seo", workspace_id: "w7G", label: "Seo engine", focused: true },
          ],
          panes: [
            { ...makePane("w7G:pM4", { agent: "claude", focused: false }), workspace_id: "w7G", tab_id: "t-tya" },
            { ...makePane("w7G:pM1", { agent: "agy", focused: true }), workspace_id: "w7G", tab_id: "t-seo" },
          ],
          agents: [],
        } as unknown as SessionSnapshot),
        voicePipeline: {
          broadcastContextualUpdate: async (summary, paneId, meta) => {
            broadcasts.push({ summary, paneId, meta });
          },
        },
        getConversation: async () => ({
          turns: [
            { role: "assistant", ts: null, parts: [{ kind: "text", phase: "final_answer", text: "Release run failed on mobile cart check." }] },
          ],
        }),
      });

      // Unwatched background worker (tya-258) should NOT interrupt the live voice session
      await service.handlePaneStatusChange({
        paneId: "w7G:pM4",
        status: "done",
        agent: "claude",
        previousStatus: "working",
      });
      expect(broadcasts).toHaveLength(0);
      expect((await service.getPortfolioSnapshot()).recentUpdates).toHaveLength(0);

      // Once a pane is watched (e.g. via getPaneContext/sendMessageToSession), its completion IS broadcast with exact attribution + shared recentUpdates provenance
      service.watchPane("w7G:pM4");
      await service.handlePaneStatusChange({
        paneId: "w7G:pM4",
        status: "done",
        agent: "claude",
        previousStatus: "working",
      });
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]!.summary).toContain('Update from "tya-258" (claude):');
      expect(broadcasts[0]!.summary).toContain("Release run failed on mobile cart check.");

      const snap = await service.getPortfolioSnapshot();
      expect(snap.recentUpdates).toHaveLength(1);
      expect(snap.recentUpdates![0]).toMatchObject({
        paneId: "w7G:pM4",
        tabName: "tya-258",
        agent: "claude",
        kind: "completion",
        truncated: false,
      });
    });

    it("suppresses TUI-footer-only scrape flickers (geo-478 Codex warning bar) and strips footer chrome from mixed screen output", async () => {
      const broadcasts: Array<{ summary: string; paneId?: string }> = [];
      let screenPayload = [
        "› [Pasted Content 3236 chars]",
        "────────────────────────────────────────────────────────────",
        "GPT-6.1-Sol high · ~/.cache/agent-wt/geo-playbook-geo-478 ⚠ 2 warnings · f2 to view",
      ].join("\n");

      const service = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [{ tab_id: "t-geo", workspace_id: "w7G", label: "geo-478", focused: false }],
          panes: [{ ...makePane("w7G:pMG", { agent: "codex", focused: false }), workspace_id: "w7G", tab_id: "t-geo" }],
          agents: [],
        } as unknown as SessionSnapshot),
        voicePipeline: {
          broadcastContextualUpdate: async (summary, paneId) => {
            broadcasts.push({ summary, paneId });
          },
        },
        getConversation: async () => ({ turns: [] }),
        paneReadText: async () => screenPayload,
      });
      service.watchPane("w7G:pMG");

      // Chrome-only screen flicker must be suppressed completely
      await service.handlePaneStatusChange({
        paneId: "w7G:pMG",
        status: "idle",
        agent: "codex",
        previousStatus: "working",
      });
      expect(broadcasts).toHaveLength(0);

      // Single-line combined paste + divider + Codex footer must also be suppressed
      screenPayload = "› [Pasted Content 3236 chars] ────────── GPT-6.1-Sol high · ~/.cache/agent-wt/geo-playbook-geo-478 ⚠ 2 warnings · f2 to view";
      await service.handlePaneStatusChange({
        paneId: "w7G:pMG",
        status: "done",
        agent: "codex",
        previousStatus: "working",
      });
      expect(broadcasts).toHaveLength(0);

      // Mixed output: keep real answer, strip Codex/AGY/Claude footer chrome
      screenPayload = [
        "All 14 acceptance checks passed on geo-478.",
        "──────────────────────────────────────────",
        "GPT-6.1-Sol high · ~/.cache/agent-wt/geo-playbook-geo-478 ⚠ 2 warnings · f2 to view",
        "esc to cancel · Gemini 4 Neon · high",
      ].join("\n");
      await service.handlePaneStatusChange({
        paneId: "w7G:pMG",
        status: "done",
        agent: "codex",
        previousStatus: "working",
      });
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]!.summary).toContain("All 14 acceptance checks passed on geo-478.");
      expect(broadcasts[0]!.summary).not.toContain("2 warnings");
      expect(broadcasts[0]!.summary).not.toContain("Gemini 4 Neon");

      // Single-line mixed output (real prose + inline Codex footer) and real compiler warning / model prose must NOT be dropped
      const singleLineBroadcasts: Array<{ summary: string; meta?: { truncated?: boolean } }> = [];
      let mixedScreen = "Build finished: 0 errors, ⚠ 2 warnings; Benchmarked GPT-6.1-Sol high at 990ms ────────── GPT-6.1-Sol high · ~/repo ⚠ 2 warnings · f2 to view";
      const mixedService = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [{ tab_id: "t-long", workspace_id: "w7G", label: "x".repeat(140), focused: false }],
          panes: [{ ...makePane("w7G:pL1", { agent: "codex", focused: false }), workspace_id: "w7G", tab_id: "t-long" }],
          agents: [],
        } as unknown as SessionSnapshot),
        voicePipeline: {
          broadcastContextualUpdate: async (summary, _paneId, meta) => {
            singleLineBroadcasts.push({ summary, meta });
          },
        },
        getConversation: async () => ({ turns: [] }),
        paneReadText: async () => mixedScreen,
      });
      mixedService.watchPane("w7G:pL1");
      await mixedService.handlePaneStatusChange({
        paneId: "w7G:pL1",
        status: "done",
        agent: "codex",
        previousStatus: "working",
      });
      expect(singleLineBroadcasts).toHaveLength(1);
      expect(singleLineBroadcasts[0]!.summary).toContain("Build finished: 0 errors, ⚠ 2 warnings");
      expect(singleLineBroadcasts[0]!.summary).toContain("Benchmarked GPT-6.1-Sol high at 990ms");
      expect(singleLineBroadcasts[0]!.summary).not.toContain("f2 to view");
      expect(singleLineBroadcasts[0]!.summary.length).toBeLessThanOrEqual(400);

      // >4 screen lines marks truncated=true and includes truncation marker even when the last 4 lines are short
      const multiLineBroadcasts: Array<{ summary: string; meta?: { truncated?: boolean } }> = [];
      const multiLineService = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [{ tab_id: "t-m", workspace_id: "w7G", label: "Seo engine", focused: false }],
          panes: [{ ...makePane("w7G:pM9", { agent: "agy", focused: false }), workspace_id: "w7G", tab_id: "t-m" }],
          agents: [],
        } as unknown as SessionSnapshot),
        voicePipeline: {
          broadcastContextualUpdate: async (summary, _paneId, meta) => {
            multiLineBroadcasts.push({ summary, meta });
          },
        },
        getConversation: async () => ({ turns: [] }),
        paneReadText: async () => "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6",
      });
      multiLineService.watchPane("w7G:pM9");
      await multiLineService.handlePaneStatusChange({
        paneId: "w7G:pM9",
        status: "done",
        agent: "agy",
        previousStatus: "working",
      });
      expect(multiLineBroadcasts).toHaveLength(1);
      expect(multiLineBroadcasts[0]!.meta?.truncated).toBe(true);
      expect(multiLineBroadcasts[0]!.summary).toContain("[truncated — call getPaneContext for full output]");
      expect(multiLineBroadcasts[0]!.summary.length).toBeLessThanOrEqual(400);
    });

    it("does NOT add an unwatched background AGY pane to watchedPaneIds when suppressing a false-positive status-bar prompt", async () => {
      const broadcasts: string[] = [];
      const fallbackOpts = [{ label: "Up" }, { label: "Down" }, { label: "Enter" }, { label: "Esc" }];
      const service = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [{ tab_id: "t-bg", workspace_id: "w7G", label: "bg-agy", focused: false }],
          panes: [{ ...makePane("w7G:pBG", { agent: "agy", focused: false }), workspace_id: "w7G", tab_id: "t-bg" }],
          agents: [],
        } as unknown as SessionSnapshot),
        voicePipeline: { broadcastContextualUpdate: async (s) => { broadcasts.push(s); } },
        paneReadText: async () => "esc to cancel · Gemini 4 Neon · high",
        readPrompt: async () => ({
          agent: "agy",
          status: "blocked",
          prompt: { id: "fp-1", kind: "question", title: "Waiting for input: esc to cancel Gemini 4 Neon", options: fallbackOpts } as unknown as InteractivePrompt,
        }),
        getConversation: async () => ({
          turns: [{ role: "assistant", ts: null, parts: [{ kind: "text", phase: "final_answer", text: "Background finished." }] }],
        }),
      });

      await service.handlePaneStatusChange({ paneId: "w7G:pBG", status: "blocked", agent: "agy", previousStatus: "working" });
      expect(service.isPaneWatched("w7G:pBG")).toBe(false);
      await service.handlePaneStatusChange({ paneId: "w7G:pBG", status: "done", agent: "agy", previousStatus: "working" });
      expect(broadcasts).toHaveLength(0);
    });

    it("deduplicates identical sendMessageToSession calls (including concurrent Promise.all, symmetric wa<->whatsapp aliases) without regressing wa-inbox", async () => {
      const delivered: Array<{ paneId: string; text: string }> = [];
      const service = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [
            { tab_id: "t-wa", workspace_id: "w7G", label: "whatsapp", focused: false },
            { tab_id: "t-wai", workspace_id: "w7G", label: "wa-inbox", focused: false },
          ],
          panes: [
            { ...makePane("w7G:pKS", { agent: "agy", focused: false }), workspace_id: "w7G", tab_id: "t-wa", title: "wa" },
            { ...makePane("w7G:pWI", { agent: "claude", focused: false }), workspace_id: "w7G", tab_id: "t-wai" },
          ],
          agents: [],
        } as unknown as SessionSnapshot),
        submitText: async (paneId, text) => {
          delivered.push({ paneId, text });
        },
        sendDedupeWindowMs: 40,
      });

      // Concurrent duplicate sends across aliases "wa", "whatsapp", and raw pane ID must serialize and deliver once
      const [first, second, thirdByRawId] = await Promise.all([
        service.sendMessageToSession(
          { paneId: "wa", message: "A Brazilian proxy is available right now." },
          { roomName: "r1", activePaneId: null }
        ),
        service.sendMessageToSession(
          { paneId: "whatsapp", message: "A Brazilian proxy is available right now." },
          { roomName: "r1", activePaneId: null }
        ),
        service.sendMessageToSession(
          { paneId: "w7G:pKS", message: "A Brazilian proxy is available right now." },
          { roomName: "r1", activePaneId: null }
        ),
      ]);
      // Compound tab name "wa-inbox" must still resolve cleanly (not rewritten to "whatsapp-inbox")
      const waInboxRes = await service.sendMessageToSession(
        { paneId: "the wa-inbox tab", message: "Check unread chats." },
        { roomName: "r1", activePaneId: null }
      );
      const different = await service.sendMessageToSession(
        { paneId: "whatsapp", message: "Check replies now." },
        { roomName: "r1", activePaneId: null }
      );
      await Bun.sleep(50); // fixed wait: let 40ms sendDedupeWindowMs expire before verifying resend
      const afterExpiry = await service.sendMessageToSession(
        { paneId: "whatsapp", message: "Check replies now." },
        { roomName: "r1", activePaneId: null }
      );

      // Reverse alias: tab literally named "wa" must resolve for both "whatsapp" and "wa"
      const reverseDelivered: Array<{ paneId: string; text: string }> = [];
      const reverseService = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w7G", label: "main" }],
          tabs: [{ tab_id: "t-wa2", workspace_id: "w7G", label: "wa", focused: false }],
          panes: [{ ...makePane("w7G:pW2", { agent: "agy", focused: false }), workspace_id: "w7G", tab_id: "t-wa2" }],
          agents: [],
        } as unknown as SessionSnapshot),
        submitText: async (paneId, text) => { reverseDelivered.push({ paneId, text }); },
        sendDedupeWindowMs: 5_000,
      });
      const rev1 = await reverseService.sendMessageToSession({ paneId: "whatsapp", message: "Ping" }, { roomName: "r1", activePaneId: null });
      const rev2 = await reverseService.sendMessageToSession({ paneId: "wa", message: "Ping" }, { roomName: "r1", activePaneId: null });

      expect(first).toMatchObject({ ok: true, status: "sent", paneId: "w7G:pKS" });
      expect(first.deduplicated).toBeUndefined();
      expect(second).toMatchObject({ ok: true, status: "sent", deduplicated: true, paneId: "w7G:pKS" });
      expect(thirdByRawId).toMatchObject({ ok: true, status: "sent", deduplicated: true, paneId: "w7G:pKS" });
      expect(waInboxRes).toMatchObject({ ok: true, status: "sent", paneId: "w7G:pWI" });
      expect(different).toMatchObject({ ok: true, status: "sent", paneId: "w7G:pKS" });
      expect(afterExpiry).toMatchObject({ ok: true, status: "sent", paneId: "w7G:pKS" });
      expect(afterExpiry.deduplicated).toBeUndefined();
      expect(delivered).toEqual([
        { paneId: "w7G:pKS", text: "A Brazilian proxy is available right now." },
        { paneId: "w7G:pWI", text: "Check unread chats." },
        { paneId: "w7G:pKS", text: "Check replies now." },
        { paneId: "w7G:pKS", text: "Check replies now." },
      ]);
      expect(rev1).toMatchObject({ ok: true, status: "sent", paneId: "w7G:pW2" });
      expect(rev2).toMatchObject({ ok: true, status: "sent", deduplicated: true, paneId: "w7G:pW2" });
      expect(reverseDelivered).toEqual([{ paneId: "w7G:pW2", text: "Ping" }]);
    });

    it("pushes permission prompt requestId + question on waiting/blocked and deduplicates repeated updates", async () => {
      const broadcasts: Array<{ summary: string; paneId?: string }> = [];
      const prompt = makePrompt("perm-abc999", [{ label: "Allow" }, { label: "Deny" }], {
        title: "Write file",
        question: "Allow editing server/app.ts?",
      });

      const service = new VoiceToolsService({
        voicePipeline: {
          broadcastContextualUpdate: async (summary, paneId) => {
            broadcasts.push({ summary, paneId });
          },
        },
        readPrompt: async () => ({ prompt }),
      });

      await service.handlePaneStatusChange({
        paneId: "pane-7",
        status: "waiting",
        agent: "claude",
        previousStatus: "working",
      });
      await service.handlePaneStatusChange({
        paneId: "pane-7",
        status: "blocked",
        agent: "claude",
        previousStatus: "waiting",
      });

      expect(broadcasts.length).toBe(1);
      expect(broadcasts[0]!.paneId).toBe("pane-7");
      expect(broadcasts[0]!.summary).toContain("requestId=perm-abc999");
      expect(broadcasts[0]!.summary).toContain("Write file: Allow editing server/app.ts?");
      expect(broadcasts[0]!.summary).toContain("Ask user concisely if they allow or deny.");
      expect(service.getPendingPrompt("perm-abc999")?.paneId).toBe("pane-7");
    });
  });

  describe("VoicePipelineSession <-> VoiceToolsService integration", () => {
    it("routes spoken instruction -> sendMessageToSession -> pane delivery, and permission prompt -> verbal Allow -> answerPrompt", async () => {
      const delivered: Array<{ paneId: string; text: string }> = [];
      const answered: Array<{ paneId: string; promptId: string; optionIndex: number }> = [];
      const brainMessagesLog: VoiceBrainMessage[][] = [];
      const ttsInputs: string[] = [];

      const activePrompt = makePrompt("perm-live-1", [
        { label: "Allow" },
        { label: "Deny" },
      ], {
        title: "Run command",
        question: "Allow running bun test?",
      });

      let voiceTools!: VoiceToolsService;

      const brain: VoiceBrainClient = {
        generate: async ({ messages }): Promise<VoiceBrainResponse> => {
          brainMessagesLog.push(messages);
          const last = messages.at(-1);
          if (last?.role === "tool") {
            return { text: "Done.", toolCalls: [], skipped: false };
          }
          if (last?.content === "Run git status") {
            return {
              text: "Running git status now.",
              toolCalls: [
                {
                  id: "tc_send_1",
                  name: "sendMessageToSession",
                  arguments: { message: "git status" },
                },
              ],
              skipped: false,
            };
          }
          if (last?.content?.includes("[CONTEXT UPDATE]: Agent needs permission (requestId=perm-live-1)")) {
            return {
              text: "Claude wants to run bun test. Allow or deny?",
              toolCalls: [],
              skipped: false,
            };
          }
          if (last?.content === "Allow") {
            return {
              text: "Allowed.",
              toolCalls: [
                {
                  id: "tc_perm_1",
                  name: "processPermissionRequest",
                  arguments: { requestId: "perm-live-1", decision: "allow" },
                },
              ],
              skipped: false,
            };
          }
          return { text: "", toolCalls: [], skipped: true };
        },
      };

      const tts: TtsClient = {
        synthesizeStream: (text) => {
          ttsInputs.push(text);
          return (async function* () {
            yield makePcm16Bytes(TTS_SAMPLES_PER_FRAME);
          })();
        },
      };

      const manager = new VoicePipelineManager({
        greetOnConnect: false,
        defaultHooks: {
          onToolCall: (toolCall, context) => voiceTools.handleToolCall(toolCall, context),
        },
        factories: {
          createRoom: () => new MockRoom(),
          createAudioSource: (sr, ch) => new MockAudioSource(sr, ch),
          createAudioTrack: (name, source) => ({ name, source }),
          createAudioStream: (_track: RemoteTrack, sr: number, ch: number) =>
            new ReadableStream<AudioFrame>({ start: (c) => c.close() }),
          createSttClient: () => new MockSttClient(),
          createBrainClient: () => brain,
          createTtsClient: () => tts,
        },
      });

      voiceTools = new VoiceToolsService({
        voicePipeline: manager,
        sessionSnapshot: async () => makeSnapshot([makePane("pane-active", { focused: true })]),
        submitText: async (paneId, text) => {
          delivered.push({ paneId, text });
        },
        readPrompt: async () => ({ prompt: activePrompt }),
        answerPrompt: async (params) => {
          answered.push({ ...params, optionIndex: params.optionIndex ?? 0 });
          return { ok: true };
        },
      });

      const session: VoicePipelineSession = await manager.ensureSession(
        "ovis-voice-int",
        TEST_CREDS,
        undefined,
        { activePaneId: "pane-active" }
      );
      // Also attach a second session pinned to another pane to verify pane-targeted routing
      const otherSession = await manager.ensureSession(
        "ovis-voice-other",
        TEST_CREDS,
        undefined,
        { activePaneId: "pane-other" }
      );

      // 1. Spoken instruction -> tool call -> pane delivery
      await session.processUserUtterance("Run git status");
      expect(delivered).toEqual([{ paneId: "pane-active", text: "git status" }]);
      expect(ttsInputs).toContain("Running git status now.");

      // 2. Pane enters blocked/waiting -> VoiceToolsService pushes [CONTEXT UPDATE] with requestId to pane-active session only
      await voiceTools.handlePaneStatusChange({
        paneId: "pane-active",
        status: "blocked",
        agent: "claude",
        previousStatus: "working",
      });
      expect(ttsInputs).toContain("Claude wants to run bun test. Allow or deny?");
      expect(otherSession.currentActivePaneId).toBe("pane-other");

      // 3. User says "Allow" -> Brain calls processPermissionRequest -> answerPrompt called with option 0
      await session.processUserUtterance("Allow");
      expect(answered).toEqual([
        { paneId: "pane-active", promptId: "perm-live-1", optionIndex: 0 },
      ]);
      expect(ttsInputs).toContain("Allowed.");

      await manager.stopAll();
    });
  });

  describe("listPanes, getPaneContext, and switchActivePane", () => {
    it("listPanes returns open panes with IDs, titles, running agents, and focus status", async () => {
      const service = new VoiceToolsService({
        sessionSnapshot: async () =>
          makeSnapshot([
            makePane("pane-1", { focused: false, agent: "codex", status: "working" }),
            makePane("pane-2", { focused: true, agent: "claude", status: "idle" }),
          ]),
      });

      const res = await service.listPanes();
      expect(res.ok).toBe(true);
      expect(res.status).toBe("done");
      expect(res.panes).toHaveLength(2);
      expect(res.panes?.[0]).toEqual({
        paneId: "pane-1",
        title: "Pane pane-1",
        agent: "codex",
        status: "working",
        focused: false,
      });
      expect(res.panes?.[1]).toEqual({
        paneId: "pane-2",
        title: "Pane pane-2",
        agent: "claude",
        status: "idle",
        focused: true,
      });
    });

    it("getPaneContext reads latest conversation turn and screen output", async () => {
      const service = new VoiceToolsService({
        sessionSnapshot: async () =>
          makeSnapshot([
            makePane("pane-focused", { focused: true, agent: "claude" }),
          ]),
        getConversation: async () => ({
          turns: [
            {
              role: "assistant",
              parts: [{ kind: "text", phase: "final_answer", text: "The unit tests passed with 100% coverage." }],
            } as unknown as import("../shared/protocol.ts").ConversationTurn,
          ],
        }),
        paneReadText: async () => "PASS server/voice-bridge.test.ts\nAll tests passed",
      });

      const res = await service.getPaneContext({}, { roomName: "r1", activePaneId: null });
      expect(res.ok).toBe(true);
      expect(res.paneId).toBe("pane-focused");
      expect(res.agent).toBe("claude");
      expect(res.latestAnswer).toBe("The unit tests passed with 100% coverage.");
      expect(res.output).toContain("All tests passed");
    });

    it("switchActivePane returns target paneId when valid", async () => {
      const service = new VoiceToolsService();
      const res = await service.switchActivePane({ paneId: "pane-42" }, { roomName: "r1", activePaneId: "pane-1" });
      expect(res).toEqual({ ok: true, status: "done", paneId: "pane-42" });
    });

    it("switchActivePane fails when paneId is missing", async () => {
      const service = new VoiceToolsService();
      const res = await service.switchActivePane({ paneId: "" }, { roomName: "r1", activePaneId: "pane-1" });
      expect(res.ok).toBe(false);
      expect(res.error).toBe("missing_pane_id");
    });

    it("resolves sessions by human tab label, ordinal, and partial name", async () => {
      const snapshot: SessionSnapshot = {
        workspaces: [{ workspace_id: "ws-1", label: "Ovis", active_tab_id: "tab-1", agent_status: "idle", focused: true, number: 1, pane_count: 2, tab_count: 2 }],
        tabs: [
          { tab_id: "tab-voice", label: "ovis voice feature", number: 1, pane_count: 1, agent_status: "working", focused: true, workspace_id: "ws-1" },
          { tab_id: "tab-orch", label: "orchestrator", number: 2, pane_count: 1, agent_status: "idle", focused: false, workspace_id: "ws-1" },
        ],
        panes: [
          { pane_id: "w7G:pFG", tab_id: "tab-voice", workspace_id: "ws-1", focused: true, agent: "codex", agent_status: "working", revision: 1, terminal_id: "t1" },
          { pane_id: "w7G:p2N", tab_id: "tab-orch", workspace_id: "ws-1", focused: false, agent: "claude", agent_status: "idle", revision: 1, terminal_id: "t2" },
        ],
        agents: [],
      } as unknown as SessionSnapshot;

      const service = new VoiceToolsService({
        sessionSnapshot: async () => snapshot,
      });

      const listRes = await service.listPanes();
      expect(listRes.ok).toBe(true);
      expect(listRes.panes).toHaveLength(2);
      expect(listRes.panes?.[0]).toEqual({
        paneId: "w7G:pFG",
        title: "ovis voice feature",
        tabName: "ovis voice feature",
        workspace: "Ovis",
        index: 1,
        agent: "codex",
        status: "working",
        focused: true,
      });

      // Target by tab substring "voice"
      const switchVoice = await service.switchActivePane({ paneId: "voice" }, { roomName: "r1", activePaneId: "w7G:p2N" });
      expect(switchVoice.paneId).toBe("w7G:pFG");

      // Target by ordinal "second"
      const switchSecond = await service.switchActivePane({ paneId: "second" }, { roomName: "r1", activePaneId: "w7G:pFG" });
      expect(switchSecond.paneId).toBe("w7G:p2N");
    });

    it("handles interactive question choices, custom answers, and multi-step follow-ups", async () => {
      const prompt1 = makePrompt(
        "q-step1",
        [
          { label: "Development mode (hot reload)", description: "Runs bun --watch" },
          { label: "Production build", description: "Runs optimized bundle" },
        ],
        {
          kind: "question",
          title: "Select execution mode",
          question: "Which environment mode should we launch?",
          custom_option_index: 2,
        }
      );

      const prompt2 = makePrompt(
        "q-step2",
        [
          { label: "Port 7317" },
          { label: "Port 3000" },
        ],
        {
          kind: "question",
          title: "Select port",
          question: "Which port should the server listen on?",
        }
      );

      let currentPrompt: InteractivePrompt | null = prompt1;
      const submittedAnswers: Array<Record<string, unknown>> = [];

      const service = new VoiceToolsService({
        readPrompt: async () => ({ prompt: currentPrompt, status: "blocked" }),
        answerPrompt: async (params) => {
          submittedAnswers.push(params);
          // Transition to step 2 after step 1 is answered
          if (params.promptId === "q-step1") {
            currentPrompt = prompt2;
          } else {
            currentPrompt = null;
          }
          return { ok: true };
        },
      });

      // 1. Answer step 1 by choosing option text "development"
      const res1 = await service.processPermissionRequest(
        { requestId: "q-step1", decision: "development" },
        { roomName: "r1", activePaneId: "pane-active" }
      );

      expect(res1.ok).toBe(true);
      expect(submittedAnswers[0]).toEqual({
        paneId: "pane-active",
        promptId: "q-step1",
        optionIndex: 0,
        customText: undefined,
      });
      // Detected next prompt seamlessly
      expect(res1.nextPrompt?.id).toBe("q-step2");
      expect(res1.message).toContain("Which port should the server listen on?");

      // 2. Answer step 2 by option number "2"
      const res2 = await service.processPermissionRequest(
        { requestId: "q-step2", decision: "option 2" },
        { roomName: "r1", activePaneId: "pane-active" }
      );
      expect(res2.ok).toBe(true);
      expect(submittedAnswers[1]).toEqual({
        paneId: "pane-active",
        promptId: "q-step2",
        optionIndex: 1,
        customText: undefined,
      });
    });
  });

  describe("spawnProjectSession readiness, delivery verification, and hijack protection (NIK-861)", () => {
    it("waits until the newly spawned AGY pane reports idle before sending the initial task and returns delivered=true", async () => {
      const sentTexts: Array<{ paneId: string; text: string }> = [];
      let snapshotReads = 0;

      const service = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 500,
        spawnReadyPollMs: 10,
        sleep: async () => {},
        sessionSnapshot: async () => {
          snapshotReads += 1;
          const newPaneReady = snapshotReads >= 4;
          return {
            workspaces: [{ workspace_id: "w1", title: "Main" }],
            tabs: [
              { tab_id: "t1", workspace_id: "w1", label: "Fixer", root_pane_id: "w1:pFixer" },
              ...(snapshotReads >= 2
                ? [{ tab_id: "t2", workspace_id: "w1", label: "OLX studios", root_pane_id: "w1:pNew" }]
                : []),
            ],
            panes: [
              { pane_id: "w1:pFixer", tab_id: "t1", cwd: "/tmp/demo-user", agent: "agy", agent_status: "idle" } as any,
              ...(snapshotReads >= 2
                ? [{
                    pane_id: "w1:pNew",
                    tab_id: "t2",
                    cwd: "/tmp/demo-user/Business/agency/geo-playbook",
                    agent: newPaneReady ? "agy" : undefined,
                    agent_status: newPaneReady ? "idle" : "unknown",
                  } as any]
                : []),
            ],
          } as any;
        },
        tabCreate: async (opts) => ({
          tab: { tab_id: "t2", workspace_id: opts.workspaceId, label: opts.label } as any,
          root_pane: { pane_id: "w1:pNew" } as any,
        }),
        agentStart: async () => ({}),
        paneReadText: async () => "",
        paneSendText: async (paneId, text) => { sentTexts.push({ paneId, text }); },
        paneSendKeys: async () => {},
        noteSubmitted: () => {},
      });

      const res = await service.spawnProjectSession({
        project: "geo",
        agent: "agy",
        forceNew: true,
        tabName: "OLX studios",
        task: "Find studios near Main Street 100",
      });

      expect(res.ok).toBe(true);
      expect(res.delivered).toBe(true);
      expect(res.reused).toBe(false);
      expect(snapshotReads).toBeGreaterThanOrEqual(4);
      expect(sentTexts).toEqual([{ paneId: "w1:pNew", text: "Find studios near Main Street 100" }]);
    });

    it("detects a startup folder-trust prompt and returns needs_approval with delivered=false without sending task text", async () => {
      const sentTexts: Array<{ paneId: string; text: string }> = [];

      const service = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 200,
        spawnReadyPollMs: 10,
        sleep: async () => {},
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t2", workspace_id: "w1", label: "OVIS OSS", root_pane_id: "w1:pTrust" }],
          panes: [{ pane_id: "w1:pTrust", tab_id: "t2", cwd: "/tmp/demo-user", agent: "agy", agent_status: "unknown" } as any],
        }) as any,
        tabCreate: async () => ({
          tab: { tab_id: "t2", workspace_id: "w1", label: "OVIS OSS" } as any,
          root_pane: { pane_id: "w1:pTrust" } as any,
        }),
        agentStart: async () => ({}),
        paneReadText: async () => "Do you trust the contents of this project?\n1. Yes, trust this folder",
        paneSendText: async (paneId, text) => { sentTexts.push({ paneId, text }); },
        paneSendKeys: async () => {},
        noteSubmitted: () => {},
      });

      const res = await service.spawnProjectSession({
        project: "home",
        agent: "agy",
        forceNew: true,
        tabName: "OVIS OSS",
        task: "Prepare open-source repo",
      });

      expect(res.ok).toBe(true);
      expect(res.status).toBe("needs_approval");
      expect(res.delivered).toBe(false);
      expect(sentTexts).toHaveLength(0);
    });

    it("returns started_not_ready with delivered=false if the spawned agent never becomes ready before timeout", async () => {
      const sentTexts: Array<{ paneId: string; text: string }> = [];

      const service = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 20,
        spawnReadyPollMs: 10,
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t2", workspace_id: "w1", label: "Slow AGY", root_pane_id: "w1:pSlow" }],
          panes: [{ pane_id: "w1:pSlow", tab_id: "t2", cwd: "/tmp/demo-user", agent_status: "unknown" } as any],
        }) as any,
        tabCreate: async () => ({
          tab: { tab_id: "t2", workspace_id: "w1", label: "Slow AGY" } as any,
          root_pane: { pane_id: "w1:pSlow" } as any,
        }),
        agentStart: async () => ({}),
        paneReadText: async () => "Loading...",
        paneSendText: async (paneId, text) => { sentTexts.push({ paneId, text }); },
        paneSendKeys: async () => {},
        noteSubmitted: () => {},
      });

      const res = await service.spawnProjectSession({
        project: "home",
        agent: "agy",
        forceNew: true,
        tabName: "Slow AGY",
        task: "Run audit",
      });

      expect(res.ok).toBe(true);
      expect(res.status).toBe("started_not_ready");
      expect(res.delivered).toBe(false);
      expect(sentTexts).toHaveLength(0);
    });

    it("never auto-reuses Fixer or hijacks an unrelated idle pane when a distinct tabName is requested", async () => {
      const createdTabs: Array<{ label?: string }> = [];
      const sentTexts: Array<{ paneId: string; text: string }> = [];

      const service = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 200,
        spawnReadyPollMs: 10,
        sleep: async () => {},
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [
            { tab_id: "tFixer", workspace_id: "w1", label: "Fixer", root_pane_id: "w1:pFixer" },
            { tab_id: "tOther", workspace_id: "w1", label: "Random idle", root_pane_id: "w1:pOther" },
            ...(createdTabs.length > 0
              ? [{ tab_id: "tMic", workspace_id: "w1", label: "OLX microphones", root_pane_id: "w1:pMic" }]
              : []),
          ],
          panes: [
            { pane_id: "w1:pFixer", tab_id: "tFixer", cwd: "/tmp/demo-user", agent: "agy", agent_status: "idle" } as any,
            { pane_id: "w1:pOther", tab_id: "tOther", cwd: "/tmp/demo-user", agent: "agy", agent_status: "idle" } as any,
            ...(createdTabs.length > 0
              ? [{ pane_id: "w1:pMic", tab_id: "tMic", cwd: "/tmp/demo-user", agent: "agy", agent_status: "idle" } as any]
              : []),
          ],
        }) as any,
        tabCreate: async (opts) => {
          createdTabs.push({ label: opts.label });
          return {
            tab: { tab_id: "tMic", workspace_id: opts.workspaceId, label: opts.label } as any,
            root_pane: { pane_id: "w1:pMic" } as any,
          };
        },
        agentStart: async () => ({}),
        paneReadText: async () => "",
        paneSendText: async (paneId, text) => { sentTexts.push({ paneId, text }); },
        paneSendKeys: async () => {},
        noteSubmitted: () => {},
      });

      // Even WITHOUT forceNew: true, requesting tabName="OLX microphones" must NOT hijack Fixer or "Random idle"
      const res = await service.spawnProjectSession({
        project: "home",
        agent: "agy",
        tabName: "OLX microphones",
        task: "Find USB-C microphones on OLX",
      });

      expect(res.ok).toBe(true);
      expect(res.reused).toBe(false);
      expect(res.delivered).toBe(true);
      expect(res.paneId).toBe("w1:pMic");
      expect(createdTabs).toEqual([{ label: "OLX microphones" }]);
      expect(sentTexts).toEqual([{ paneId: "w1:pMic", text: "Find USB-C microphones on OLX" }]);
    });

    it("reports resolvedFrom on getPaneContext when paneId is omitted vs explicit", async () => {
      const service = new VoiceToolsService({
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t1", workspace_id: "w1", label: "Olx", root_pane_id: "w1:pOlx" }],
          panes: [{ pane_id: "w1:pOlx", tab_id: "t1", cwd: "/tmp/demo-user", agent: "agy", agent_status: "idle", focused: true } as any],
        }) as any,
        getConversation: async () => ({ turns: [] }),
        paneReadText: async () => "OLX blocked by Cloudflare",
      });

      const implicitRes = await service.getPaneContext({ lines: 20 }, { roomName: "r1", activePaneId: "w1:pOlx" });
      expect(implicitRes.ok).toBe(true);
      expect(implicitRes.resolvedFrom).toBe("active_pane");
      expect(implicitRes.tabName).toBe("Olx");

      const explicitRes = await service.getPaneContext({ paneId: "Olx", lines: 20 }, { roomName: "r1", activePaneId: null });
      expect(explicitRes.ok).toBe(true);
      expect(explicitRes.resolvedFrom).toBe("explicit");
    });

    it("does not false-ready on shell prompt (❯), busy bar ('esc to cancel'), or 'waiting'/'ended' statuses", async () => {
      const sentTexts: Array<{ paneId: string; text: string }> = [];
      let poll = 0;

      // Case 1: Shell prompt before agent starts, then busy 'esc to cancel', then actual idle
      const service = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 500,
        spawnReadyPollMs: 10,
        sleep: async () => {},
        sessionSnapshot: async () => {
          poll += 1;
          const status = poll < 3 ? "unknown" : poll === 3 ? "working" : "idle";
          return {
            workspaces: [{ workspace_id: "w1", title: "Main" }],
            tabs: [{ tab_id: "t2", workspace_id: "w1", label: "Check", root_pane_id: "w1:pNew" }],
            panes: [{
              pane_id: "w1:pNew",
              tab_id: "t2",
              cwd: "/tmp/demo-user",
              agent: poll >= 3 ? "agy" : undefined,
              agent_status: status,
            } as any],
          } as any;
        },
        tabCreate: async () => ({
          tab: { tab_id: "t2", workspace_id: "w1", label: "Check" } as any,
          root_pane: { pane_id: "w1:pNew" } as any,
        }),
        agentStart: async () => ({}),
        paneReadText: async () => (poll < 3 ? "❯ agy" : "esc to cancel"),
        paneSendText: async (paneId, text) => { sentTexts.push({ paneId, text }); },
        paneSendKeys: async () => {},
        noteSubmitted: () => {},
      });

      const okRes = await service.spawnProjectSession({
        project: "home",
        agent: "agy",
        forceNew: true,
        tabName: "Check",
        task: "Run check",
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.delivered).toBe(true);
      expect(poll).toBeGreaterThanOrEqual(4);
      expect(sentTexts).toHaveLength(1);

      // Case 2: 'waiting' status returns needs_approval (never ready)
      const waitingService = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 200,
        spawnReadyPollMs: 10,
        sleep: async () => {},
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t3", workspace_id: "w1", label: "Wait", root_pane_id: "w1:pWait" }],
          panes: [{ pane_id: "w1:pWait", tab_id: "t3", cwd: "/tmp/demo-user", agent: "agy", agent_status: "waiting", agent_session: { id: "s1" } } as any],
        }) as any,
        tabCreate: async () => ({ tab: { tab_id: "t3", workspace_id: "w1", label: "Wait" } as any, root_pane: { pane_id: "w1:pWait" } as any }),
        agentStart: async () => ({}),
        readPrompt: async () => ({ prompt: { id: "p1", question: "Trust workspace?", options: [] } as any }),
        paneReadText: async () => "",
      });
      const waitRes = await waitingService.spawnProjectSession({ project: "home", agent: "agy", forceNew: true, tabName: "Wait", task: "Do work" });
      expect(waitRes.status).toBe("needs_approval");
      expect(waitRes.delivered).toBe(false);

      // Case 3: 'ended' status fails fast with agent_exited
      const endedService = new VoiceToolsService({
        submitDelayMs: 0,
        spawnReadyTimeoutMs: 200,
        spawnReadyPollMs: 10,
        sleep: async () => {},
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t4", workspace_id: "w1", label: "Crash", root_pane_id: "w1:pCrash" }],
          panes: [{ pane_id: "w1:pCrash", tab_id: "t4", cwd: "/tmp/demo-user", agent: "agy", agent_status: "ended", agent_session: { id: "s2" } } as any],
        }) as any,
        tabCreate: async () => ({ tab: { tab_id: "t4", workspace_id: "w1", label: "Crash" } as any, root_pane: { pane_id: "w1:pCrash" } as any }),
        agentStart: async () => ({}),
        paneReadText: async () => "",
      });
      const crashRes = await endedService.spawnProjectSession({ project: "home", agent: "agy", forceNew: true, tabName: "Crash", task: "Do work" });
      expect(crashRes.ok).toBe(false);
      expect(crashRes.error).toBe("agent_exited");
      expect(crashRes.delivered).toBe(false);
    });
  });

  describe("Dec 5 live call regressions: WA ASR aliases, Braille chrome filter, and stale post-send completion suppression", () => {
    it("resolves 'w a', 'w eight', 'w8', 'codex w eight', and 'session w eight' to the whatsapp tab", () => {
      const snapshot = {
        workspaces: [{ workspace_id: "w1", title: "Main" }],
        tabs: [
          { tab_id: "t1", workspace_id: "w1", label: "codex-route", root_pane_id: "w1:p1" },
          { tab_id: "t2", workspace_id: "w1", label: "whatsapp", root_pane_id: "w1:p2" },
        ],
        panes: [
          { pane_id: "w1:p1", tab_id: "t1", cwd: "/tmp/demo-user", agent: "codex", agent_status: "idle" } as any,
          { pane_id: "w1:p2", tab_id: "t2", cwd: "/tmp/demo-user", agent: "agy", agent_status: "idle" } as any,
        ],
      } as unknown as SessionSnapshot;

      for (const spoken of ["wa", "w a", "w.a.", "w eight", "w8", "session w eight", "codex w eight", "double u a", "whatsapp"]) {
        const resolved = resolvePaneInfo(spoken, snapshot);
        expect(resolved?.pane.pane_id).toBe("w1:p2");
      }
    });

    it("strips Codex Braille banner art and idle prompt placeholder so fresh Codex panes emit zero proactive spam", async () => {
      const broadcasts: string[] = [];
      const service = new VoiceToolsService({
        voicePipeline: {
          broadcastContextualUpdate: async (summary) => { broadcasts.push(summary); },
        },
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t1", workspace_id: "w1", label: "codex-route", root_pane_id: "w1:p1" }],
          panes: [{ pane_id: "w1:p1", tab_id: "t1", cwd: "/tmp/demo-user", agent: "codex", agent_status: "idle" } as any],
        }) as unknown as SessionSnapshot,
        getConversation: async () => ({ turns: [] }),
        paneReadText: async () => [
          "⠈⠿⣿⣿⣿⣿⣶⣾⣿⣿⣿⣿⠟⠋⠁",
          "⣠⣼⣿⣿⡟ ⠙⠛⠛⠛⠻⠛⢿⣿⣿⣿⣿⣷⣾⣿⣿⣿⡿⠏",
          "⠈⠙⠛⠿⠿⠿⠿⠛⠉",
          "OpenAI Codex (v0.42.0)",
          "› Ask Codex to do anything",
        ].join("\n"),
      });

      service.watchPane("w1:p1");
      await service.handlePaneStatusChange({
        paneId: "w1:p1",
        previousStatus: "working",
        status: "idle",
        agent: "codex",
      });
      expect(broadcasts).toHaveLength(0);
    });

    it("suppresses stale pre-send completion echoes right after sendMessageToSession, then broadcasts once a new answer arrives", async () => {
      const broadcasts: string[] = [];
      let currentReply = "Launched and flying at full speed: Stage 1 backlinks finished.";
      const service = new VoiceToolsService({
        submitDelayMs: 0,
        voicePipeline: {
          broadcastContextualUpdate: async (summary) => { broadcasts.push(summary); },
        },
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [{ tab_id: "t1", workspace_id: "w1", label: "Seo engine", root_pane_id: "w1:pMW" }],
          panes: [{ pane_id: "w1:pMW", tab_id: "t1", cwd: "/tmp/demo-user", agent: "agy", agent_status: "working" } as any],
        }) as unknown as SessionSnapshot,
        getConversation: async () => ({
          turns: [{ role: "assistant", parts: [{ kind: "text", phase: "final_answer", text: currentReply }] }] as any,
        }),
        paneSendText: async () => {},
        paneSendKeys: async () => {},
        noteSubmitted: () => {},
      });

      await service.sendMessageToSession(
        { paneId: "Seo engine", message: "When do the 6 videos finish?" },
        { roomName: "r1", activePaneId: null }
      );

      // Stale working->idle bounce with the old pre-send message MUST be suppressed
      await service.handlePaneStatusChange({
        paneId: "w1:pMW",
        previousStatus: "working",
        status: "idle",
        agent: "agy",
      });
      expect(broadcasts).toHaveLength(0);

      // Once the agent actually produces a new answer, the completion MUST broadcast
      currentReply = "ETA is 18 minutes for all 6 MP4 renders.";
      await service.handlePaneStatusChange({
        paneId: "w1:pMW",
        previousStatus: "working",
        status: "done",
        agent: "agy",
      });
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]).toContain("ETA is 18 minutes");
    });

    it("does not watch a newly spawned session for completion when spawned without an initial task", async () => {
      const service = new VoiceToolsService({
        submitDelayMs: 0,
        sessionSnapshot: async () => ({
          workspaces: [{ workspace_id: "w1", title: "Main" }],
          tabs: [],
          panes: [],
        }) as unknown as SessionSnapshot,
        tabCreate: async (opts) => ({
          tab: { tab_id: "tNew", workspace_id: opts.workspaceId, label: opts.label } as any,
          root_pane: { pane_id: "w1:pNew" } as any,
        }),
        agentStart: async () => ({}),
      });

      const res = await service.spawnProjectSession({ project: "home", agent: "codex", tabName: "codex-root" });
      expect(res.ok).toBe(true);
      expect(service.isPaneWatched("w1:pNew")).toBe(false);
    });
  });

  describe("ClickUp list routing and safety rules", () => {
    it("routes personal to Personal tasks list and crm to CRM leads list", () => {
      expect(resolveProjectMapping("personal").clickupListId).toBe(CLICKUP_PERSONAL_TASKS_LIST_ID);
      expect(resolveProjectMapping("crm").clickupListId).toBe(CLICKUP_CRM_LEADS_LIST_ID);
      expect(resolveProjectMapping("leads").clickupListId).toBe(CLICKUP_CRM_LEADS_LIST_ID);
      expect(resolveProjectMapping("clients").clickupListId).toBe(CLICKUP_CRM_LEADS_LIST_ID);
    });

    it("strips Linear ticket IDs, applies clean tags (never linear), and enforces 650ms write pacing", async () => {
      const calls: Array<{ url: string; body: { name: string; description: string; tags: string[] } }> = [];
      const sleeps: number[] = [];
      const service = new VoiceToolsService({
        clickupApiToken: "test_clickup_token",
        clickupWritePacingMs: 650,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
          return new Response(JSON.stringify({ id: "cu_1", url: "https://app.clickup.com/t/cu_1" }), { status: 200 });
        }) as unknown as typeof fetch,
      });

      const r1 = await service.manageTasks({
        action: "create_clickup",
        project: "personal",
        title: "GEO-1019 Renew gym membership",
        description: "Before Friday",
      });
      const r2 = await service.manageTasks({
        action: "create_clickup",
        project: "crm",
        title: "Follow up with Acme partner",
      });

      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.url).toBe(`https://api.clickup.com/api/v2/list/${CLICKUP_PERSONAL_TASKS_LIST_ID}/task`);
      expect(calls[0]!.body.name).toBe("Renew gym membership");
      expect(calls[0]!.body.tags).toEqual(["founder-action", "voice-capture"]);
      expect(calls[0]!.body.tags).not.toContain("linear");

      expect(calls[1]!.url).toBe(`https://api.clickup.com/api/v2/list/${CLICKUP_CRM_LEADS_LIST_ID}/task`);
      expect(calls[1]!.body.name).toBe("Follow up with Acme partner");
      expect(calls[1]!.body.tags).toEqual(["crm", "voice-capture"]);
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
      expect(sleeps[0]!).toBeGreaterThan(0);
      expect(sleeps[0]!).toBeLessThanOrEqual(650);
    });
  });
});
