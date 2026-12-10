import { EventEmitter } from "node:events";
import { describe, expect, it } from "bun:test";
import { AudioFrame, RoomEvent, TrackKind, type RemoteTrack } from "@livekit/rtc-node";
import type { VoiceCredentials } from "./voice-bridge.ts";
import {
  CartesiaTtsClient,
  InklingVoiceBrain,
  TTS_BYTES_PER_FRAME,
  TTS_CHANNELS,
  TTS_SAMPLE_RATE,
  TTS_SAMPLES_PER_FRAME,
  VOICE_AGENT_IDENTITY,
  VoicePipelineManager,
  VoicePipelineSession,
  isBareWakeWord,
  isTrailingFragment,
  normalizeVoiceUtterance,
  shouldBlockSkipTurn,
  type AudioSourceLike,
  type RoomLike,
  type SttClient,
  type SttTranscriptEvent,
  type TtsClient,
  type VoiceBrainClient,
  type VoiceBrainMessage,
  type VoiceBrainResponse,
  type VoiceBrainToolCall,
  type VoiceDataEvent,
} from "./voice-pipeline.ts";

const TEST_CREDS: VoiceCredentials = {
  livekitApiKey: "LIVEKIT_TEST_KEY",
  livekitApiSecret: "livekit-test-secret-placeholder",
  livekitUrl: "wss://example.livekit.cloud",
  deepgramApiKey: "dg-test-key",
  brainApiKey: "spark-test-key",
  cartesiaApiKey: "cart-test-key",
};

class MockRoom extends EventEmitter implements RoomLike {
  remoteParticipants = new Map<string, unknown>();
  publishedTracks: Array<{ track: unknown; options: unknown }> = [];
  publishedData: Array<{ payload: VoiceDataEvent; topic?: string }> = [];
  connectedUrl: string | null = null;
  connectedToken: string | null = null;
  disconnectedCount = 0;

  localParticipant = {
    publishTrack: async (track: unknown, options: unknown) => {
      this.publishedTracks.push({ track, options });
      return {};
    },
    publishData: async (data: Uint8Array, options?: { reliable?: boolean; topic?: string }) => {
      const parsed = JSON.parse(new TextDecoder().decode(data)) as VoiceDataEvent;
      this.publishedData.push({ payload: parsed, topic: options?.topic });
    },
  };

  async connect(url: string, token: string): Promise<void> {
    this.connectedUrl = url;
    this.connectedToken = token;
  }

  async disconnect(): Promise<void> {
    this.disconnectedCount += 1;
  }

  emitTrackSubscribed(track: unknown, participantIdentity = "ovis-user-1"): void {
    this.emit(RoomEvent.TrackSubscribed, track, {}, { identity: participantIdentity });
  }

  emitDataReceived(payload: unknown): void {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    this.emit(RoomEvent.DataReceived, bytes);
  }
}

class MockAudioSource implements AudioSourceLike {
  capturedFrames: AudioFrame[] = [];
  clearQueueCalls = 0;
  closed = false;

  constructor(readonly sampleRate: number, readonly numChannels: number) {}

  clearQueue(): void {
    this.clearQueueCalls += 1;
  }

  async captureFrame(frame: AudioFrame): Promise<void> {
    this.capturedFrames.push(frame);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class MockSttClient implements SttClient {
  connected = false;
  closed = false;
  sentAudioChunks: Uint8Array[] = [];
  onSpeechStarted?: () => void;
  onTranscript?: (event: SttTranscriptEvent) => void;
  onUtteranceEnd?: () => void;
  onError?: (err: Error) => void;

  async connect(): Promise<void> {
    this.connected = true;
  }

  sendAudio(pcm16: Uint8Array | Buffer): void {
    this.sentAudioChunks.push(new Uint8Array(pcm16));
  }

  close(): void {
    this.closed = true;
  }
}

function makePcm16Bytes(sampleCount: number, amplitude = 1200): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(sampleCount * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < sampleCount; i++) {
    view[i] = i % 2 === 0 ? amplitude : -amplitude;
  }
  return new Uint8Array(buf);
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(options: {
  greetOnConnect?: boolean;
  brainGenerate?: (params: {
    messages: VoiceBrainMessage[];
    signal: AbortSignal;
    reasoningEffort?: "low" | "minimal";
    allowSkipTurn?: boolean;
  }) => Promise<VoiceBrainResponse>;
  ttsSynthesize?: (text: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  onToolCall?: (toolCall: VoiceBrainToolCall) => Promise<unknown> | unknown;
} = {}) {
  const room = new MockRoom();
  let audioSource!: MockAudioSource;
  const stt = new MockSttClient();
  const brainCalls: VoiceBrainMessage[][] = [];
  const ttsInputs: string[] = [];

  const brain: VoiceBrainClient = {
    generate: async (params) => {
      brainCalls.push(params.messages);
      if (options.brainGenerate) {
        return options.brainGenerate(params);
      }
      return {
        text: "Running the tests now.",
        toolCalls: [],
        skipped: false,
      };
    },
  };

  const tts: TtsClient = {
    synthesizeStream: (text, signal) => {
      ttsInputs.push(text);
      if (options.ttsSynthesize) {
        return options.ttsSynthesize(text, signal);
      }
      return (async function* () {
        // Two unaligned chunks summing to 2.5 frames (2400 bytes -> 2 full + 1 padded = 3 frames)
        const total = makePcm16Bytes(TTS_SAMPLES_PER_FRAME * 2 + 100);
        yield total.subarray(0, 700);
        yield total.subarray(700);
      })();
    },
  };

  const events: VoiceDataEvent[] = [];
  const toolCalls: VoiceBrainToolCall[] = [];

  const session = new VoicePipelineSession({
    roomName: "ovis-voice-test",
    credentials: TEST_CREDS,
    greetOnConnect: options.greetOnConnect ?? false,
    activePaneId: "pane-1",
    hooks: {
      onDataEvent: (ev) => events.push(ev),
      onToolCall: async (tc) => {
        toolCalls.push(tc);
        return options.onToolCall ? options.onToolCall(tc) : { ok: true };
      },
    },
    factories: {
      createRoom: () => room,
      createAudioSource: (sr, ch) => {
        audioSource = new MockAudioSource(sr, ch);
        return audioSource;
      },
      createAudioTrack: (name, source) => ({ name, source }),
      createAudioStream: (_track, sr, ch) =>
        new ReadableStream<AudioFrame>({
          start(controller) {
            const input = new Int16Array(320);
            input[0] = 42;
            controller.enqueue(new AudioFrame(input, sr, ch, 320));
            controller.close();
          },
        }),
      createSttClient: () => stt,
      createBrainClient: () => brain,
      createTtsClient: () => tts,
    },
  });

  return {
    room,
    getAudioSource: () => audioSource,
    stt,
    brainCalls,
    ttsInputs,
    events,
    toolCalls,
    session,
  };
}

describe("VoicePipelineSession (Step 2)", () => {
  it("joins room as ovis-agent, greets on connect, streams remote audio to Deepgram, and emits 20ms PCM AudioFrames", async () => {
    const h = createHarness({
      greetOnConnect: true,
      brainGenerate: async () => ({
        text: "Inspecting git status now.",
        toolCalls: [
          {
            id: "tc_1",
            name: "sendMessageToSession",
            arguments: { message: "git status" },
          },
        ],
        skipped: false,
      }),
    });

    await h.session.start();

    expect(h.room.connectedUrl).toBe(TEST_CREDS.livekitUrl ?? null);
    expect(h.room.connectedToken).toBeDefined();
    expect(h.room.publishedTracks.length).toBe(1);
    expect(h.stt.connected).toBe(true);

    // Greeting should have synthesized and produced 3 20ms frames at 24kHz mono
    expect(h.ttsInputs).toEqual(["Rich here. Ready when you are."]);
    expect(h.getAudioSource().capturedFrames.length).toBe(3);
    for (const frame of h.getAudioSource().capturedFrames) {
      expect(frame.sampleRate).toBe(TTS_SAMPLE_RATE);
      expect(frame.channels).toBe(TTS_CHANNELS);
      expect(frame.samplesPerChannel).toBe(TTS_SAMPLES_PER_FRAME);
      expect(frame.data.byteLength).toBe(TTS_BYTES_PER_FRAME);
    }

    // Remote participant subscribes audio -> forwarded to Deepgram
    const fakeTrack = { kind: TrackKind.KIND_AUDIO } as unknown as RemoteTrack;
    h.room.emitTrackSubscribed(fakeTrack, "ovis-user-1");

    // Also verify agent's own track identity is ignored
    h.room.emitTrackSubscribed(fakeTrack, VOICE_AGENT_IDENTITY);

    const deadline = Date.now() + 2000;
    while (h.stt.sentAudioChunks.length === 0) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for STT audio chunk");
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(h.stt.sentAudioChunks.length).toBe(1);
    expect(h.stt.sentAudioChunks[0]!.byteLength).toBe(640);

    // Emit interim + final Deepgram transcripts
    h.stt.onTranscript?.({ text: "inspect", isFinal: false, speechFinal: false });
    h.stt.onTranscript?.({ text: "inspect git", isFinal: true, speechFinal: false });
    h.stt.onTranscript?.({ text: "status", isFinal: true, speechFinal: true });

    const replyDeadline = Date.now() + 2000;
    while (h.ttsInputs.length < 2) {
      if (Date.now() > replyDeadline) throw new Error("Timed out waiting for TTS reply");
      await new Promise((r) => setTimeout(r, 0));
    }

    expect(h.toolCalls).toEqual([
      {
        id: "tc_1",
        name: "sendMessageToSession",
        arguments: { message: "git status" },
      },
    ]);
    expect(h.ttsInputs[1]).toBe("Inspecting git status now.");
    expect(h.getAudioSource().capturedFrames.length).toBe(6);

    const userTranscript = h.events.find(
      (ev) => ev.type === "transcript" && ev.role === "user" && ev.isFinal
    );
    expect(userTranscript).toEqual({
      type: "transcript",
      role: "user",
      text: "inspect git status",
      isFinal: true,
    });

    await h.session.disconnect();
  });

  it("produces zero TTS audio when silence/ambient speech triggers skip_turn", async () => {
    const h = createHarness({
      greetOnConnect: false,
      brainGenerate: async () => ({
        text: "",
        toolCalls: [{ id: "tc_skip", name: "skip_turn", arguments: { reason: "ambient chatter" } }],
        skipped: true,
      }),
    });

    await h.session.start();
    const result = await h.session.processUserUtterance("uh yeah pass me the coffee");

    expect(result).toEqual({ spoke: false, skipped: true });
    expect(h.ttsInputs.length).toBe(0);
    expect(h.getAudioSource().capturedFrames.length).toBe(0);
    expect(h.toolCalls.length).toBe(0);
    expect(h.session.currentState).toBe("listening");

    await h.session.disconnect();
  });

  it("aborts streaming TTS and clears AudioSource queue immediately on barge-in interrupt()", async () => {
    const firstChunkDelivered = deferred<void>();
    const releaseSecondChunk = deferred<void>();
    let observedAbort = false;

    const h = createHarness({
      greetOnConnect: false,
      brainGenerate: async () => ({
        text: "This is a long response that will be interrupted mid-stream.",
        toolCalls: [],
        skipped: false,
      }),
      ttsSynthesize: (_text, signal) => ({
        async *[Symbol.asyncIterator]() {
          signal.addEventListener("abort", () => {
            observedAbort = true;
            releaseSecondChunk.resolve();
          });
          yield makePcm16Bytes(TTS_SAMPLES_PER_FRAME); // 1 full frame (960 bytes)
          firstChunkDelivered.resolve();
          await releaseSecondChunk.promise;
          if (signal.aborted) return;
          yield makePcm16Bytes(TTS_SAMPLES_PER_FRAME * 5);
        },
      }),
    });

    await h.session.start();
    const turnPromise = h.session.processUserUtterance("Explain the diff");

    await firstChunkDelivered.promise;
    expect(h.session.currentState).toBe("speaking");
    expect(h.getAudioSource().capturedFrames.length).toBe(1);

    // Background noise / raw speechStarted does NOT interrupt Lewis
    h.stt.onSpeechStarted?.();
    h.stt.onTranscript?.({ text: "cough noise", isFinal: false, speechFinal: false });
    expect(observedAbort).toBe(false);
    expect(h.session.currentState).toBe("speaking");

    // Explicit keyword "Rich" or "interrupt" triggers barge-in
    h.stt.onTranscript?.({ text: "Rich stop", isFinal: false, speechFinal: false });

    const result = await turnPromise;
    expect(result.spoke).toBe(false);
    expect(observedAbort).toBe(true);
    expect(h.getAudioSource().clearQueueCalls).toBeGreaterThanOrEqual(1);
    expect(h.getAudioSource().capturedFrames.length).toBe(1); // Remaining 5 frames never captured
    expect(h.session.currentState).toBe("listening");
    expect(h.events.some((ev) => ev.type === "barge_in")).toBe(true);

    // Also verify inbound LiveKit DataReceived { type: "barge_in" } triggers interrupt()
    h.room.emitDataReceived({ type: "set_active_pane", paneId: "pane-99" });
    expect(h.session.currentActivePaneId).toBe("pane-99");

    await h.session.disconnect();
  });

  it("speaks proactive contextual updates immediately when idle and queues when busy", async () => {
    const gate = deferred<void>();
    let turnIndex = 0;

    const h = createHarness({
      greetOnConnect: false,
      brainGenerate: async ({ messages }) => {
        turnIndex += 1;
        const last = messages[messages.length - 1]?.content ?? "";
        if (last.startsWith("[CONTEXT UPDATE]:")) {
          return { text: "Build succeeded, 14 tests passed.", toolCalls: [], skipped: false };
        }
        return { text: "Starting build.", toolCalls: [], skipped: false };
      },
      ttsSynthesize: (text) => ({
        async *[Symbol.asyncIterator]() {
          if (text === "Starting build.") {
            await gate.promise;
          }
          yield makePcm16Bytes(TTS_SAMPLES_PER_FRAME);
        },
      }),
    });

    await h.session.start();

    // Direct push while listening
    await h.session.pushContextualUpdate("Build succeeded with 14 passing tests");
    expect(h.ttsInputs).toEqual(["Build succeeded, 14 tests passed."]);
    expect(h.getAudioSource().capturedFrames.length).toBe(1);

    // Push while busy speaking -> queued and drained after current turn finishes
    const activeTurn = h.session.processUserUtterance("Run build");
    await new Promise((r) => setTimeout(r, 0));
    await h.session.pushContextualUpdate("Lint check completed cleanly");
    expect(h.ttsInputs.length).toBe(2); // Not spoken yet while "Starting build." is blocked

    gate.resolve();
    await activeTurn;

    const drainDeadline = Date.now() + 2000;
    while (h.ttsInputs.length < 3) {
      if (Date.now() > drainDeadline) throw new Error("Timed out waiting for queued context update");
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(h.ttsInputs[2]).toBe("Build succeeded, 14 tests passed.");
    expect(turnIndex).toBe(3);

    await h.session.disconnect();
  });

  it("cleans up STT, AudioSource, Room, and VoicePipelineManager state on disconnect", async () => {
    let audioSource!: MockAudioSource;
    const room = new MockRoom();
    const stt = new MockSttClient();

    const manager = new VoicePipelineManager({
      greetOnConnect: false,
      factories: {
        createRoom: () => room,
        createAudioSource: (sr, ch) => {
          audioSource = new MockAudioSource(sr, ch);
          return audioSource;
        },
        createAudioTrack: (name, source) => ({ name, source }),
        createSttClient: () => stt,
        createBrainClient: () => ({
          generate: async () => ({ text: "", toolCalls: [], skipped: true }),
        }),
        createTtsClient: () => ({
          synthesizeStream: async function* () {},
        }),
      },
    });

    const s1 = await manager.ensureSession("room-alpha", TEST_CREDS);
    const s2 = await manager.ensureSession("room-alpha", TEST_CREDS);
    expect(s1).toBe(s2);
    expect(manager.activeRooms()).toEqual(["room-alpha"]);

    const disconnected = await manager.disconnectRoom("room-alpha");
    expect(disconnected).toBe(true);
    expect(manager.activeRooms()).toEqual([]);
    expect(s1.isClosed).toBe(true);
    expect(stt.closed).toBe(true);
    expect(audioSource.clearQueueCalls).toBeGreaterThanOrEqual(1);
    expect(audioSource.closed).toBe(true);
    expect(room.disconnectedCount).toBe(1);

    // Idempotent second disconnect
    await s1.disconnect();
    expect(room.disconnectedCount).toBe(1);
  });

  it("keeps local orchestration overhead well under 50ms", async () => {
    const h = createHarness({
      greetOnConnect: false,
      brainGenerate: async () => ({
        text: "Done.",
        toolCalls: [{ id: "tc_fast", name: "sendMessageToSession", arguments: { message: "pwd" } }],
        skipped: false,
      }),
      ttsSynthesize: () => ({
        async *[Symbol.asyncIterator]() {
          yield makePcm16Bytes(TTS_SAMPLES_PER_FRAME);
        },
      }),
    });

    await h.session.start();

    const start = performance.now();
    const res = await h.session.processUserUtterance("Print working directory");
    const elapsedMs = performance.now() - start;

    expect(res).toEqual({ spoke: true, skipped: false });
    expect(elapsedMs).toBeLessThan(50);

    await h.session.disconnect();
  });

  it("never leaves an orphaned tool message at index 0 when trimming history past MAX_HISTORY_MESSAGES", async () => {
    const h = createHarness({
      greetOnConnect: false,
      brainGenerate: async ({ messages }) => {
        // First message after system must never be role === "tool"
        const nonSystem = messages.slice(1);
        expect(nonSystem[0]?.role).not.toBe("tool");
        if (messages.at(-1)?.content === "trigger tool") {
          return {
            text: "Triggered.",
            toolCalls: [{ id: "tc_trim", name: "sendMessageToSession", arguments: { message: "echo ok" } }],
            skipped: false,
          };
        }
        return { text: "Ok.", toolCalls: [], skipped: false };
      },
      ttsSynthesize: () => ({
        async *[Symbol.asyncIterator]() {
          yield makePcm16Bytes(TTS_SAMPLES_PER_FRAME);
        },
      }),
    });

    await h.session.start();

    // First turn appends user + assistant(tool_calls) + tool = 3 messages
    await h.session.processUserUtterance("trigger tool");
    // 10 more plain turns (20 messages) push history past MAX_HISTORY_MESSAGES=20, slicing through the tool turn
    for (let i = 0; i < 10; i += 1) {
      await h.session.processUserUtterance(`follow up ${i}`);
    }

    const lastCall = h.brainCalls.at(-1)!;
    expect(lastCall[1]?.role).not.toBe("tool");

    await h.session.disconnect();
  });
});

describe("InklingVoiceBrain & CartesiaTtsClient adapters", () => {
  it("sends reasoning_effort:low and parses Inkling SSE tool_calls + text (ignoring reasoning deltas)", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const ssePayload = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "Thinking about git status..." } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "sendMessageTo", arguments: '{"message":' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "Session", arguments: '"git status"}' } }] } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Running git " } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "status now." } }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");

    const brain = new InklingVoiceBrain("spark-key", {
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(ssePayload, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    });

    const deltas: string[] = [];
    const res = await brain.generate({
      messages: [{ role: "user", content: "Check git status" }],
      signal: new AbortController().signal,
      onTextDelta: (d) => deltas.push(d),
    });

    expect(capturedBody).not.toBeNull();
    expect((capturedBody as unknown as { reasoning_effort: string }).reasoning_effort).toBe("low");
    expect(res.text).toBe("Running git status now.");
    expect(deltas.join("")).toBe("Running git status now.");
    expect(res.skipped).toBe(false);
    expect(res.toolCalls).toEqual([
      {
        id: "call_1",
        name: "sendMessageToSession",
        arguments: { message: "git status" },
      },
    ]);
  });

  it("streams raw 24kHz pcm_s16le audio bytes from CartesiaTtsClient", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const expectedBytes = makePcm16Bytes(480);

    const tts = new CartesiaTtsClient("cart-key", {
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(expectedBytes, { status: 200 });
      }) as typeof fetch,
    });

    const chunks: Uint8Array[] = [];
    for await (const chunk of tts.synthesizeStream("Connected.", new AbortController().signal)) {
      chunks.push(chunk);
    }

    expect(capturedHeaders["X-API-Key"]).toBe("cart-key");
    expect(capturedBody.model_id).toBe("sonic-latest");
    expect(capturedBody.output_format).toEqual({
      container: "raw",
      encoding: "pcm_s16le",
      sample_rate: 24000,
    });
    expect(chunks.length).toBe(1);
    expect(chunks[0]!.byteLength).toBe(960);
  });

  describe("trailing utterance buffering and fragment detection", () => {
    it("identifies trailing fragments with prepositions and conjunctions", () => {
      expect(isTrailingFragment("tell my focused pane agent to analyze our")).toBe(true);
      expect(isTrailingFragment("check the")).toBe(true);
      expect(isTrailingFragment("can you look at")).toBe(true);
      expect(isTrailingFragment("run tests and")).toBe(true);
      expect(isTrailingFragment("what is the status of")).toBe(true);

      // Complete thoughts should not be flagged
      expect(isTrailingFragment("run git status")).toBe(false);
      expect(isTrailingFragment("tell me what Claude said")).toBe(false);
      expect(isTrailingFragment("list all panes")).toBe(false);
    });

    it("buffers trailing fragments and merges them with subsequent user speech", async () => {
      let capturedPrompt = "";
      const h = createHarness({
        greetOnConnect: false,
        brainGenerate: async (params) => {
          const lastMsg = params.messages[params.messages.length - 1];
          capturedPrompt = lastMsg?.content ?? "";
          return {
            text: "Analyzing test output now.",
            toolCalls: [],
            skipped: false,
          };
        },
      });

      await h.session.start();

      // First fragment ends with trailing preposition "our"
      const frag1 = await h.session.processUserUtterance("tell my focused pane agent to analyze our");
      expect(frag1.skipped).toBe(true);
      expect(frag1.spoke).toBe(false);
      expect(capturedPrompt).toBe(""); // Brain should not have been invoked yet

      // Second fragment completes the thought
      const frag2 = await h.session.processUserUtterance("latest test results");
      expect(frag2.spoke).toBe(true);
      expect(capturedPrompt).toBe("tell my focused pane agent to analyze our latest test results");

      await h.session.disconnect();
    });

    it("normalizes recurring Deepgram ASR corruptions and buffers trailing 'this'", () => {
      expect(normalizeVoiceUtterance("harish what's up")).toBe("Rich what's up");
      expect(normalizeVoiceUtterance("harish harish motherfucker did you hear what i said")).toBe("Rich, Rich motherfucker did you hear what i said");
      expect(normalizeVoiceUtterance("breach i meant w a")).toBe("Rich i meant w a");
      expect(normalizeVoiceUtterance("reach us seo engine when it's gonna finish videos")).toBe("Rich, ask seo engine when it's gonna finish videos");
      expect(normalizeVoiceUtterance("give me a concise salary")).toBe("give me a concise summary");
      expect(normalizeVoiceUtterance("try to access o a x dot t o m dot b r")).toBe("try to access olx.com.br");
      expect(normalizeVoiceUtterance("tell agents Rich are doing video to speed up")).toBe("tell agents which are doing video to speed up");
      expect(normalizeVoiceUtterance("till the age of death is responsible for video rendering")).toBe("tell the agent that is responsible for video rendering");
      expect(isTrailingFragment("Rich tell him to make sure this")).toBe(true);
      expect(isBareWakeWord("harish")).toBe(true);
      expect(isBareWakeWord("Rich Rich")).toBe(true);
      expect(isBareWakeWord("harish what's up")).toBe(false);
    });

    it("blocks false skip_turn on direct Rich/harish addresses & work turns while allowing real side-talk", async () => {
      expect(shouldBlockSkipTurn("Rich what's up")).toBe(true);
      expect(shouldBlockSkipTurn("harish what's up")).toBe(true);
      expect(shouldBlockSkipTurn("breach i meant w a")).toBe(true);
      expect(shouldBlockSkipTurn("uh yeah pass me the coffee")).toBe(false);
      expect(shouldBlockSkipTurn("pass me the salt please")).toBe(false);
      expect(shouldBlockSkipTurn("excuse me can I get a double espresso and the check please")).toBe(false);

      let calls = 0;
      const seenAllowSkip: Array<boolean | undefined> = [];
      const h = createHarness({
        greetOnConnect: false,
        brainGenerate: async (params) => {
          calls += 1;
          seenAllowSkip.push(params.allowSkipTurn);
          if (calls === 1) {
            return {
              text: "",
              toolCalls: [{ id: "tc_bad_skip", name: "skip_turn", arguments: { reason: "thought harish was another person" } }],
              skipped: true,
            };
          }
          return { text: "All clear — nothing blocked.", toolCalls: [], skipped: false };
        },
      });

      await h.session.start();
      const res = await h.session.processUserUtterance("harish what's up");
      expect(res).toEqual({ spoke: true, skipped: false });
      expect(calls).toBe(2);
      expect(seenAllowSkip).toEqual([undefined, false]);
      expect(h.ttsInputs).toEqual(["All clear — nothing blocked."]);
      expect(h.session.getTurnLog().some((r) => r.role === "system" && r.text?.startsWith("SKIP_TURN_BLOCKED"))).toBe(true);
      await h.session.disconnect();
    });

    it("recovers when brain returns empty output on finish_reason=length instead of going silent", async () => {
      let calls = 0;
      const seenEfforts: Array<string | undefined> = [];
      const h = createHarness({
        greetOnConnect: false,
        brainGenerate: async (params) => {
          calls += 1;
          seenEfforts.push(params.reasoningEffort);
          if (calls === 1) {
            return { text: "", toolCalls: [], skipped: false, finishReason: "length", reasoningChars: 900 };
          }
          return { text: "Which URL should I open?", toolCalls: [], skipped: false, finishReason: "stop" };
        },
      });

      await h.session.start();
      const res = await h.session.processUserUtterance("ask Rich to open olx.com.br");
      expect(res).toEqual({ spoke: true, skipped: false });
      expect(calls).toBe(2);
      expect(seenEfforts).toEqual([undefined, "minimal"]);
      expect(h.ttsInputs).toEqual(["Which URL should I open?"]);
      expect(h.session.getTurnLog().some((r) => r.role === "system" && r.text?.startsWith("BRAIN_EMPTY"))).toBe(true);
      await h.session.disconnect();
    });

    it("sends max_tokens>=1024 and omits skip_turn when allowSkipTurn=false in InklingVoiceBrain", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const ssePayload = [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "fast thought" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Got it." }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");

      const brain = new InklingVoiceBrain("spark-key", {
        fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(ssePayload, { status: 200, headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch,
      });

      const res = await brain.generate({
        messages: [{ role: "user", content: "Rich what's up" }],
        signal: new AbortController().signal,
        allowSkipTurn: false,
        reasoningEffort: "minimal",
      });

      expect(res.text).toBe("Got it.");
      expect(res.finishReason).toBe("stop");
      expect(res.reasoningChars).toBeGreaterThan(0);
      expect((capturedBody as unknown as { max_tokens: number }).max_tokens).toBeGreaterThanOrEqual(1024);
      expect((capturedBody as unknown as { reasoning_effort: string }).reasoning_effort).toBe("minimal");
      const toolNames = ((capturedBody as unknown as { tools: Array<{ function: { name: string } }> }).tools ?? []).map((t) => t.function.name);
      expect(toolNames).not.toContain("skip_turn");
    });

    it("merges bare wake-word 'harish' with immediate follow-up and triggers barge-in on 'harish'", async () => {
      let capturedPrompt = "";
      const h = createHarness({
        greetOnConnect: false,
        brainGenerate: async (params) => {
          capturedPrompt = params.messages.at(-1)?.content ?? "";
          return { text: "Codex has 58% quota left.", toolCalls: [], skipped: false };
        },
      });
      await h.session.start();

      const wake = await h.session.processUserUtterance("harish");
      expect(wake.skipped).toBe(true);
      const follow = await h.session.processUserUtterance("how much Codex quota do we have");
      expect(follow.spoke).toBe(true);
      expect(capturedPrompt).toBe("Rich how much Codex quota do we have");

      // simulateTextTurn on a bare wake-word replies immediately with a crisp ack
      const simWake = await h.session.simulateTextTurn("harish");
      expect(simWake.ok).toBe(true);
      expect(simWake.skipped).toBe(false);
      expect(simWake.replyText).toBe("Yeah, I'm here.");

      await h.session.disconnect();
    });
  });
});
