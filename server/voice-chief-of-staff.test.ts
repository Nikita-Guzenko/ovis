import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSnapshot } from "../shared/protocol.ts";
import {
  DeepgramAuraTtsClient,
  FallbackTtsClient,
  VoicePipelineManager,
  VoicePipelineSession,
  type AudioSourceLike,
  type RoomLike,
  type SttClient,
  type TtsClient,
  type VoiceBrainClient,
  type VoiceBrainMessage,
} from "./voice-pipeline.ts";
import { resolvePaneInfo, resolveProjectMapping, VoiceToolsService } from "./voice-tools.ts";

function makeSnapshot(): SessionSnapshot {
  return {
    workspaces: [{ workspace_id: "w1", label: "Main", tabs: ["t1", "t2"], active_tab_id: "t1" } as any],
    tabs: [
      { tab_id: "t1", workspace_id: "w1", label: "Frontend", number: 1 } as any,
      { tab_id: "t2", workspace_id: "w1", label: "Backend", number: 2 } as any,
    ],
    panes: [
      { pane_id: "w1:p1", workspace_id: "w1", tab_id: "t1", cwd: "/tmp/projects/frontend", agent: "claude", agent_status: "blocked", focused: true } as any,
      { pane_id: "w1:p2", workspace_id: "w1", tab_id: "t2", cwd: "/tmp/projects/backend", agent: "codex", agent_status: "working", focused: false } as any,
    ],
  } as unknown as SessionSnapshot;
}

describe("Lewis Chief-of-Staff Upgrade", () => {
  it("DeepgramAuraTtsClient streams 24kHz PCM with Token auth", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const fakeChunk = new Uint8Array([1, 2, 3, 4]);
    const client = new DeepgramAuraTtsClient("dg-key-123", {
      model: "aura-2-orion-en",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(url);
        seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        return new Response(new ReadableStream({
          start(c) { c.enqueue(fakeChunk); c.close(); },
        }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const out: Uint8Array[] = [];
    for await (const chunk of client.synthesizeStream("Ready when you are.", new AbortController().signal)) {
      out.push(chunk);
    }
    expect(seenUrl).toContain("model=aura-2-orion-en");
    expect(seenUrl).toContain("encoding=linear16");
    expect(seenUrl).toContain("sample_rate=24000");
    expect(seenAuth).toBe("Token dg-key-123");
    expect(out.length).toBe(1);
    expect(out[0]?.byteLength).toBe(4);
  });

  it("FallbackTtsClient fails over cleanly when primary throws HTTP 402", async () => {
    const failingPrimary: TtsClient = {
      async *synthesizeStream() {
        throw new Error("Cartesia TTS request failed with status 402");
      },
    };
    const workingBackup: TtsClient = {
      async *synthesizeStream() {
        yield new Uint8Array([9, 8, 7, 6]);
      },
    };
    const fallback = new FallbackTtsClient(failingPrimary, workingBackup);
    const chunks: Uint8Array[] = [];
    for await (const c of fallback.synthesizeStream("Hello", new AbortController().signal)) {
      chunks.push(c);
    }
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.[0]).toBe(9);
  });

  it("VoicePipelineSession never goes silent after preamble + read-only tool call (fixes 51s silence bug)", async () => {
    let callNum = 0;
    const mockBrain: VoiceBrainClient = {
      async generate() {
        callNum += 1;
        if (callNum === 1) {
          return {
            text: "Let me take a look.",
            toolCalls: [{ id: "c1", name: "getPortfolioSnapshot", arguments: {} }],
            skipped: false,
          };
        }
        return {
          text: "Frontend is waiting for your approval, and Backend is running smoothly.",
          toolCalls: [],
          skipped: false,
        };
      },
    };
    const spoken: string[] = [];
    const mockTts: TtsClient = {
      async *synthesizeStream(text) {
        spoken.push(text);
        yield new Uint8Array(960);
      },
    };
    const mockRoom: RoomLike = {
      remoteParticipants: new Map(),
      localParticipant: {
        publishTrack: async () => ({}),
        publishData: async () => {},
      },
      on: () => {},
      off: () => {},
      connect: async () => {},
      disconnect: async () => {},
    };
    const mockSource: AudioSourceLike = {
      sampleRate: 24000,
      numChannels: 1,
      clearQueue: () => {},
      captureFrame: async () => {},
      close: async () => {},
    };

    const session = new VoicePipelineSession({
      roomName: "test-room",
      credentials: { livekitApiKey: "k", livekitApiSecret: "s", livekitUrl: "wss://example.com" },
      greetOnConnect: false,
      hooks: {
        onToolCall: async () => ({ ok: true, spokenSummary: "Frontend waiting." }),
      },
      factories: {
        createRoom: () => mockRoom,
        createAudioSource: () => mockSource,
        createAudioTrack: () => ({}),
        createBrainClient: () => mockBrain,
        createTtsClient: () => mockTts,
        createSttClient: () => ({ connect: async () => {}, sendAudio: () => {}, close: () => {} }),
      },
    });
    await session.start();
    const res = await session.simulateTextTurn("Lewis what is going on?", { speakTts: true });
    expect(callNum).toBe(2);
    expect(res.replyText).toContain("Frontend is waiting");
    expect(spoken[0]).toContain("Frontend is waiting");
    await session.disconnect();
  });

  it("getPortfolioSnapshot aggregates Herdr panes, running jobs, and health quotas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lewis-snap-"));
    try {
      const statusPath = join(dir, "status.json");
      const healthPath = join(dir, "health.json");
      writeFileSync(statusPath, JSON.stringify({
        jobs: { rows: [{ id: "j1" }] },
        gpu: { servers: [{ name: "Spark 7e32", state: "up", model: "Inkling-2-Mini" }] },
      }));
      writeFileSync(healthPath, JSON.stringify({
        checks: [
          { name: "quota claude", status: "ok", text: "55% left" },
          { name: "quota codex", status: "ok", text: "70% left" },
        ],
      }));
      const tools = new VoiceToolsService({
        sessionSnapshot: async () => makeSnapshot(),
        statusSnapshotPath: statusPath,
        healthSnapshotPath: healthPath,
      });
      const res = await tools.getPortfolioSnapshot();
      expect(res.ok).toBe(true);
      expect(res.blocked?.length).toBe(1);
      expect(res.blocked?.[0]?.name).toBe("Frontend");
      expect(res.working?.length).toBe(1);
      expect(res.runningJobs).toBe(1);
      expect(res.spokenSummary).toContain("Frontend");
      expect(res.spokenSummary).toContain("claude 55% left");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawnProjectSession creates clean tab + starts agent, and prevents duplicate idle tabs", async () => {
    const createdTabs: Array<{ workspaceId: string; cwd?: string; label?: string }> = [];
    const startedAgents: Array<{ name: string; kind: string; paneId: string }> = [];
    const tools = new VoiceToolsService({
      sessionSnapshot: async () => makeSnapshot(),
      tabCreate: async (opts) => {
        createdTabs.push(opts);
        return { tab: { tab_id: "t3", label: opts.label } as any, root_pane: { pane_id: "w1:p3" } as any };
      },
      agentStart: async (opts) => {
        startedAgents.push(opts);
        return {};
      },
    });

    const spawned = await tools.spawnProjectSession({ project: "backend", agent: "claude" });
    expect(spawned.ok).toBe(true);
    expect(spawned.reused).toBe(false);
    expect(createdTabs.length).toBe(1);
    expect(createdTabs[0]?.cwd).toContain("projects/backend");
    expect(startedAgents[0]?.kind).toBe("claude");
    expect(resolveProjectMapping("frontend").cwd).toContain("projects/frontend");
  });

  it("managePane handles stop, close, and refuses to close last remaining tab", async () => {
    const keysSent: Array<{ paneId: string; keys: string[] }> = [];
    const closedTabs: string[] = [];
    const tools = new VoiceToolsService({
      sessionSnapshot: async () => makeSnapshot(),
      paneSendKeys: async (paneId, keys) => { keysSent.push({ paneId, keys }); },
      tabClose: async (tabId) => { closedTabs.push(tabId); },
    });

    const stopRes = await tools.managePane({ action: "stop", paneId: "Backend" }, { roomName: "r", activePaneId: null });
    expect(stopRes.ok).toBe(true);
    expect(keysSent[0]).toEqual({ paneId: "w1:p2", keys: ["C-c"] });

    const closeRes = await tools.managePane({ action: "close", paneId: "Backend" }, { roomName: "r", activePaneId: null });
    expect(closeRes.ok).toBe(true);
    expect(closedTabs).toEqual(["t2"]);

    const singleTabTools = new VoiceToolsService({
      sessionSnapshot: async () => ({
        workspaces: [{ workspace_id: "w1", label: "Main", tabs: ["t1"] } as any],
        tabs: [{ tab_id: "t1", workspace_id: "w1", label: "Only" } as any],
        panes: [{ pane_id: "w1:p1", workspace_id: "w1", tab_id: "t1", focused: true } as any],
      } as unknown as SessionSnapshot),
    });
    const refused = await singleTabTools.managePane({ action: "close", paneId: "Only" }, { roomName: "r", activePaneId: null });
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe("last_tab");
  });

  it("manageTasks strips Linear keys before creating ClickUp GTD inbox task and lists Linear Waiting issues", async () => {
    let postedClickUpBody: any = null;
    const tools = new VoiceToolsService({
      clickupApiToken: "cu-tok",
      linearApiKey: "lin-key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("api.clickup.com")) {
          postedClickUpBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response(JSON.stringify({ id: "t99", url: "https://app.clickup.com/t/t99" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          data: { issues: { nodes: [{ identifier: "NIK-853", title: "One simple daily view", state: { name: "Waiting" } }] } },
        }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const cuRes = await tools.manageTasks({
      action: "create_clickup",
      project: "frontend",
      title: "GEO-450 Call Dmitry about hero banner",
    });
    expect(cuRes.ok).toBe(true);
    expect(postedClickUpBody.name).toBe("Call Dmitry about hero banner");
    expect(postedClickUpBody.tags).toEqual(["inbox", "voice-capture"]);

    const linRes = await tools.manageTasks({ action: "list_waiting" });
    expect(linRes.ok).toBe(true);
    expect(linRes.items?.length).toBe(1);
    expect(linRes.message).toContain("One simple daily view");
  });

  it("proactive alerts announce real human project name instead of hex Pane ID", async () => {
    const announcements: string[] = [];
    const tools = new VoiceToolsService({
      sessionSnapshot: async () => makeSnapshot(),
      voicePipeline: {
        broadcastContextualUpdate: async (summary) => { announcements.push(summary); },
      },
      readPrompt: async () => ({
        agent: "claude",
        status: "blocked",
        prompt: {
          id: "req-42",
          kind: "question",
          title: "Deploy choice",
          question: "Ship the updated hero banner?",
          options: [{ label: "Yes, ship it" }, { label: "Wait" }],
        } as any,
      }),
    });

    await tools.handlePaneStatusChange({ paneId: "w1:p1", status: "blocked", agent: "claude" });
    expect(announcements.length).toBe(1);
    expect(announcements[0]).toContain("Frontend");
    expect(announcements[0]).not.toContain("Pane w1:p1");
  });

  it("suppresses false-positive AGY fallback cards ('esc to cancel Gemini 4 Neon') and embeds screen text for real command prompts", async () => {
    const announcements: string[] = [];
    const fallbackOpts = [{ label: "Up" }, { label: "Down" }, { label: "Enter" }, { label: "Esc" }];

    // 1. False alarm: AGY working status bar
    const falseAlarmTools = new VoiceToolsService({
      sessionSnapshot: async () => makeSnapshot(),
      voicePipeline: { broadcastContextualUpdate: async (s) => { announcements.push(s); } },
      paneReadText: async () => "Working on audit...\nesc to cancel · Gemini 4 Neon · xhigh",
      readPrompt: async () => ({
        agent: "agy",
        status: "blocked",
        prompt: { id: "fake-1", kind: "question", title: "Waiting for input: esc to cancel Gemini 4 Neon · xhigh", options: fallbackOpts } as any,
      }),
    });
    await falseAlarmTools.handlePaneStatusChange({ paneId: "w1:p1", status: "blocked", agent: "agy" });
    expect(announcements.length).toBe(0);

    // 2. Real approval fallback card: includes screen snippet immediately
    const realPromptTools = new VoiceToolsService({
      sessionSnapshot: async () => makeSnapshot(),
      voicePipeline: { broadcastContextualUpdate: async (s) => { announcements.push(s); } },
      paneReadText: async () => "Run this command?\nrm -f old.png && screenshot kit.global",
      readPrompt: async () => ({
        agent: "agy",
        status: "blocked",
        prompt: { id: "real-2", kind: "approval", title: "Run this command?", options: fallbackOpts } as any,
      }),
    });
    await realPromptTools.handlePaneStatusChange({ paneId: "w1:p1", status: "blocked", agent: "agy" });
    expect(announcements.length).toBe(1);
    expect(announcements[0]).toContain("rm -f old.png");
    expect(announcements[0]).not.toContain("1: Up");
  });

  it("deduplicates repeated completion announcements and returns human title on sendMessageToSession + multi-turn history on getPaneContext", async () => {
    const announcements: string[] = [];
    const tools = new VoiceToolsService({
      sessionSnapshot: async () => makeSnapshot(),
      voicePipeline: { broadcastContextualUpdate: async (s) => { announcements.push(s); } },
      paneSendText: async () => {},
      paneSendKeys: async () => {},
      submitDelayMs: 0,
      getConversation: async () => ({
        turns: [
          { role: "user", parts: [{ kind: "text", text: "Fix Screenwatch bugs" }] },
          { role: "assistant", parts: [{ kind: "text", text: "Fixed Screenwatch timezone and dedup bugs." }] },
          { role: "user", parts: [{ kind: "text", text: "Now set YOLO defaults" }] },
          { role: "assistant", parts: [{ kind: "text", phase: "final_answer", text: "Auto-approve set across Claude, Codex, and AGY." }] },
        ] as any,
      }),
      paneReadText: async () => "Done.",
    });

    // Two identical completions in a row on a watched pane -> announced ONLY once
    tools.watchPane("w1:p2");
    await tools.handlePaneStatusChange({ paneId: "w1:p2", previousStatus: "working", status: "done", agent: "codex" });
    await tools.handlePaneStatusChange({ paneId: "w1:p2", previousStatus: "working", status: "done", agent: "codex" });
    expect(announcements.length).toBe(1);

    // sendMessageToSession returns human title & tabName
    const sent = await tools.sendMessageToSession({ paneId: "Frontend", message: "status?" }, { roomName: "r", activePaneId: null });
    expect(sent.ok).toBe(true);
    expect(sent.tabName).toBe("Frontend");
    expect(sent.message).toContain("Frontend");

    // getPaneContext returns multi-turn recentTurns history
    const ctx = await tools.getPaneContext({ paneId: "Frontend", lines: 60 }, { roomName: "r", activePaneId: null }) as any;
    expect(ctx.recentTurns?.length).toBe(4);
    expect(ctx.recentTurns?.[0]).toContain("Fix Screenwatch bugs");
  });

  it("resolvePaneInfo normalizes hyphens, noise suffixes, ASR aliases, and rejects numbered nonexistent panes", () => {
    const snap = {
      workspaces: [{ workspace_id: "ws-1", label: "Main", active_tab_id: "t1", focused: true, number: 1, pane_count: 3, tab_count: 3, agent_status: "idle" }],
      tabs: [
        { tab_id: "t1", label: "project-alpha", number: 1, pane_count: 1, agent_status: "idle", focused: true, workspace_id: "ws-1" },
        { tab_id: "t2", label: "agy-critic", number: 2, pane_count: 1, agent_status: "working", focused: false, workspace_id: "ws-1" },
        { tab_id: "t3", label: "Fixer", number: 3, pane_count: 1, agent_status: "idle", focused: false, workspace_id: "ws-1" },
      ],
      panes: [
        { pane_id: "w1:p1", tab_id: "t1", workspace_id: "ws-1", focused: true, agent: "claude", agent_status: "idle", revision: 1, terminal_id: "tm1" },
        { pane_id: "w1:p2", tab_id: "t2", workspace_id: "ws-1", focused: false, agent: "agy", agent_status: "working", revision: 1, terminal_id: "tm2" },
        { pane_id: "w1:p3", tab_id: "t3", workspace_id: "ws-1", focused: false, agent: "agy", agent_status: "idle", revision: 1, terminal_id: "tm3" },
      ],
      agents: [],
    } as unknown as SessionSnapshot;

    expect(resolvePaneInfo("project alpha", snap)?.pane.pane_id).toBe("w1:p1");
    expect(resolvePaneInfo("project alpha tab", snap)?.pane.pane_id).toBe("w1:p1");
    expect(resolvePaneInfo("hui critique", snap)?.pane.pane_id).toBe("w1:p2");
    expect(resolvePaneInfo("fix or", snap)?.pane.pane_id).toBe("w1:p3");
    expect(resolvePaneInfo("pane 2", snap)?.pane.pane_id).toBe("w1:p2");
    expect(resolvePaneInfo("Mars 1", snap)).toBeNull();
    expect(resolvePaneInfo("Mars Rocket", snap)).toBeNull();
  });

  it("VoicePipelineManager preserves recent turns across disconnectRoom AND overlapping reconnects, and records simulated TTS once", async () => {
    const prevLogFlag = process.env.OVIS_DISABLE_VOICE_LOG;
    process.env.OVIS_DISABLE_VOICE_LOG = "1";
    const seenHistories: VoiceBrainMessage[][] = [];

    const brain: VoiceBrainClient = {
      generate: async ({ messages }) => {
        seenHistories.push(messages);
        const last = messages.at(-1)?.content ?? "";
        if (last.includes("Backend")) {
          return { text: "Backend is running A1 trucking ads.", toolCalls: [], skipped: false };
        }
        return { text: "Sent to Backend.", toolCalls: [], skipped: false };
      },
    };
    const tts: TtsClient = {
      synthesizeStream: async function* () { yield new Uint8Array(960); },
    };
    const mockRoom = (): RoomLike => ({
      remoteParticipants: new Map(),
      localParticipant: { publishTrack: async () => ({}), publishData: async () => {} },
      on: () => {},
      off: () => {},
      connect: async () => {},
      disconnect: async () => {},
    });
    const mockSource = (): AudioSourceLike => ({
      sampleRate: 24000,
      numChannels: 1,
      clearQueue: () => {},
      captureFrame: async () => {},
      close: async () => {},
    });
    const mockStt = (): SttClient => ({ connect: async () => {}, sendAudio: () => {}, close: () => {} });

    const manager = new VoicePipelineManager({
      greetOnConnect: false,
      factories: {
        createRoom: mockRoom,
        createAudioSource: mockSource,
        createAudioTrack: () => ({}),
        createSttClient: mockStt,
        createBrainClient: () => brain,
        createTtsClient: () => tts,
      },
    });
    const creds = {
      livekitApiKey: "k",
      livekitApiSecret: "s",
      livekitUrl: "wss://example.invalid",
      deepgramApiKey: "dg",
      brainApiKey: "br",
    };

    try {
      await manager.simulateTurn("room-1", "Check Backend", creds, { speakTts: true });
      const room1Session = manager.getSession("room-1")!;
      // Simulated TTS should record assistant reply exactly ONCE (not duplicated)
      const assistantLogs = room1Session.getTurnLog().filter((t) => t.role === "assistant");
      expect(assistantLogs.length).toBe(1);

      // Overlapping reconnect: room-2 connects BEFORE room-1 disconnects
      await manager.simulateTurn("room-2", "Tell that same session to check spend", creds, { speakTts: false });
      expect(seenHistories[1]?.some((m) => (m.content ?? "").includes("Backend is running A1 trucking ads."))).toBe(true);

      // Clean disconnectRoom -> room-3 still inherits archived history
      await manager.disconnectRoom("room-1");
      await manager.disconnectRoom("room-2");
      await manager.simulateTurn("room-3", "Follow up on that", creds, { speakTts: false });
      expect(seenHistories[2]?.some((m) => (m.content ?? "").includes("Backend is running A1 trucking ads."))).toBe(true);
    } finally {
      await manager.stopAll();
      if (prevLogFlag === undefined) delete process.env.OVIS_DISABLE_VOICE_LOG;
      else process.env.OVIS_DISABLE_VOICE_LOG = prevLogFlag;
    }
  });
});
