import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { RoomEvent, Track } from "livekit-client";
import {
  LocalVadDetector,
  VOICE_DATA_TOPIC,
  computeRmsFromTimeDomain,
  useLiveKitVoice,
  type AudioContextLike,
  type LiveKitRoomLike,
  type LocalAudioTrackLike,
  type RemoteAudioTrackLike,
  type UseLiveKitVoiceOptions,
  type UseLiveKitVoiceResult,
} from "./useLiveKitVoice.ts";

class MockRoom implements LiveKitRoomLike {
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  connectCalls: Array<{ url: string; token: string }> = [];
  disconnectCalls = 0;
  startAudioCalls = 0;
  publishedTracks: unknown[] = [];
  publishedData: Array<{ payload: Record<string, unknown>; topic?: string; reliable?: boolean }> = [];

  localParticipant = {
    publishTrack: async (track: unknown) => {
      this.publishedTracks.push(track);
      return {};
    },
    publishData: async (
      data: Uint8Array<ArrayBuffer>,
      options?: { reliable?: boolean; topic?: string }
    ) => {
      const parsed = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown>;
      this.publishedData.push({
        payload: parsed,
        topic: options?.topic,
        reliable: options?.reliable,
      });
    },
  };

  on(event: string, listener: (...args: any[]) => void) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: any[]) => void) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: string, ...args: unknown[]) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }

  async connect(url: string, token: string): Promise<void> {
    this.connectCalls.push({ url, token });
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
  }

  async startAudio(): Promise<void> {
    this.startAudioCalls += 1;
  }
}

class MockLocalTrack implements LocalAudioTrackLike {
  isMuted = false;
  stopped = false;
  detached = false;
  muteCalls = 0;
  unmuteCalls = 0;
  mediaStreamTrack = { kind: "audio", id: "mock-mic-track" } as unknown as MediaStreamTrack;

  async mute(): Promise<this> {
    this.isMuted = true;
    this.muteCalls += 1;
    return this;
  }

  async unmute(): Promise<this> {
    this.isMuted = false;
    this.unmuteCalls += 1;
    return this;
  }

  stop(): void {
    this.stopped = true;
  }

  detach(): unknown[] {
    this.detached = true;
    return [];
  }
}

class MockRemoteAudioElement {
  autoplay = false;
  playsInline = false;
  muted = false;
  volume = 1;
  srcObject: unknown = null;
  playCalls = 0;
  pauseCalls = 0;
  removed = false;

  async play(): Promise<void> {
    this.playCalls += 1;
  }

  pause(): void {
    this.pauseCalls += 1;
  }

  remove(): void {
    this.removed = true;
  }
}

class MockRemoteAudioTrack implements RemoteAudioTrackLike {
  kind = Track.Kind.Audio;
  sid = "remote-audio-1";
  element = new MockRemoteAudioElement();
  volumes: number[] = [];
  detached = false;

  attach(): HTMLMediaElement {
    return this.element as unknown as HTMLMediaElement;
  }

  detach(): HTMLMediaElement[] {
    this.detached = true;
    return [this.element as unknown as HTMLMediaElement];
  }

  setVolume(volume: number): void {
    this.volumes.push(volume);
  }
}

function createMockAudioHarness() {
  let currentRms = 0;
  let resumed = false;
  let closed = false;

  const context: AudioContextLike = {
    state: "suspended",
    async resume() {
      resumed = true;
      context.state = "running";
    },
    async close() {
      closed = true;
      context.state = "closed";
    },
    createAnalyser() {
      return {
        fftSize: 512,
        getFloatTimeDomainData(array: Float32Array<ArrayBuffer>) {
          array.fill(currentRms);
        },
        disconnect() {},
      };
    },
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {},
      };
    },
  };

  return {
    context,
    setRms(rms: number) {
      currentRms = rms;
    },
    get resumed() {
      return resumed;
    },
    get closed() {
      return closed;
    },
  };
}

describe("useLiveKitVoice", () => {
  let renderer: ReactTestRenderer | null = null;
  let latest: UseLiveKitVoiceResult | null = null;
  let originalMediaStream: typeof globalThis.MediaStream | undefined;

  function Probe(props: UseLiveKitVoiceOptions) {
    latest = useLiveKitVoice(props);
    return createElement("div", { "data-status": latest.status, "data-phase": latest.phase });
  }

  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 40 && !done(); i++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  beforeAll(() => {
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });
  });

  beforeEach(() => {
    jest.useFakeTimers();
    latest = null;
    renderer = null;
    originalMediaStream = globalThis.MediaStream;
    Object.defineProperty(globalThis, "MediaStream", {
      configurable: true,
      value: class FakeMediaStream {
        constructor(public tracks: MediaStreamTrack[]) {}
      },
    });
  });

  afterEach(async () => {
    await act(async () => {
      renderer?.unmount();
    });
    renderer = null;
    if (originalMediaStream !== undefined) {
      Object.defineProperty(globalThis, "MediaStream", {
        configurable: true,
        value: originalMediaStream,
      });
    } else {
      Reflect.deleteProperty(globalThis, "MediaStream");
    }
    jest.useRealTimers();
  });

  it("computes normalized RMS and runs deterministic VAD echo guard & sustained speech checks", () => {
    expect(computeRmsFromTimeDomain(new Float32Array([0, 0, 0, 0]))).toBe(0);
    expect(computeRmsFromTimeDomain(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);
    expect(computeRmsFromTimeDomain(new Uint8Array([128, 128, 128, 128]))).toBe(0);
    expect(computeRmsFromTimeDomain(new Uint8Array([192, 64, 192, 64]))).toBeCloseTo(0.5, 2);

    const vad = new LocalVadDetector({
      threshold: 0.05,
      sustainedMs: 60,
      echoGuardMs: 200,
      sampleIntervalMs: 25,
    });

    vad.setPhase("speaking", 1000);
    // Inside 200ms echo guard -> never triggers
    expect(vad.evaluate({ rms: 0.4, phase: "speaking", muted: false, nowMs: 1100 })).toBe(false);
    // Past echo guard, ambient noise -> never triggers
    expect(vad.evaluate({ rms: 0.01, phase: "speaking", muted: false, nowMs: 1225 })).toBe(false);
    // Muted -> never triggers
    expect(vad.evaluate({ rms: 0.5, phase: "speaking", muted: true, nowMs: 1250 })).toBe(false);
    // Sustained loud speech for >= 60ms -> triggers once
    expect(vad.evaluate({ rms: 0.2, phase: "speaking", muted: false, nowMs: 1275 })).toBe(false);
    expect(vad.evaluate({ rms: 0.2, phase: "speaking", muted: false, nowMs: 1300 })).toBe(false);
    expect(vad.evaluate({ rms: 0.2, phase: "speaking", muted: false, nowMs: 1335 })).toBe(true);
    // Subsequent sample in same turn does not double-fire
    expect(vad.evaluate({ rms: 0.2, phase: "speaking", muted: false, nowMs: 1360 })).toBe(false);
  });

  it("connects via /api/voice/token?paneId=..., publishes local audio, and attaches remote audio", async () => {
    const room = new MockRoom();
    const localTrack = new MockLocalTrack();
    const audioHarness = createMockAudioHarness();
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    let resolveTrack!: (track: LocalAudioTrackLike) => void;
    const trackGate = new Promise<LocalAudioTrackLike>((resolve) => {
      resolveTrack = resolve;
    });

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      fetchCalls.push({ url: urlStr, init });
      if (urlStr.startsWith("/api/voice/token")) {
        return Response.json({
          token: "jwt-test-token",
          serverUrl: "wss://test.livekit.cloud",
          roomName: "ovis-voice-room-1",
        });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    await act(async () => {
      renderer = create(
        createElement(Probe, {
          paneId: "pane-alpha",
          deps: {
            fetch: mockFetch,
            createRoom: () => room,
            createLocalAudioTrack: () => trackGate,
            createAudioContext: () => audioHarness.context,
          },
        })
      );
    });

    expect(latest!.status).toBe("disconnected");
    expect(latest!.phase).toBe("listening");

    let startPromise: Promise<void>;
    await act(async () => {
      startPromise = latest!.startCall();
    });
    // Immediately enters connecting and unlocks AudioContext inside click gesture
    expect(audioHarness.resumed).toBe(true);
    expect(latest!.status).toBe("connecting");

    await act(async () => {
      resolveTrack(localTrack);
      await startPromise!;
    });

    expect(latest!.status).toBe("connected");
    expect(latest!.roomName).toBe("ovis-voice-room-1");
    expect(fetchCalls[0]?.url).toBe("/api/voice/token?paneId=pane-alpha");
    expect(room.connectCalls).toEqual([
      { url: "wss://test.livekit.cloud", token: "jwt-test-token" },
    ]);
    expect(room.startAudioCalls).toBe(1);
    expect(room.publishedTracks).toEqual([localTrack]);

    const remoteTrack = new MockRemoteAudioTrack();
    await act(async () => {
      room.emit(RoomEvent.TrackSubscribed, remoteTrack);
    });
    expect(remoteTrack.element.autoplay).toBe(true);
    expect(remoteTrack.element.playsInline).toBe(true);
    expect(remoteTrack.element.playCalls).toBe(1);
    expect(remoteTrack.element.muted).toBe(false);
  });

  it("syncs state, transcript, tool_call, and error events from ovis-voice data channel", async () => {
    const room = new MockRoom();
    const localTrack = new MockLocalTrack();
    const audioHarness = createMockAudioHarness();
    const observedTools: Array<{ name: string; args: Record<string, unknown> }> = [];
    const encoder = new TextEncoder();

    const mockFetch = (async () =>
      Response.json({
        token: "jwt-test-token",
        serverUrl: "wss://test.livekit.cloud",
        roomName: "ovis-voice-room-2",
      })) as unknown as typeof fetch;

    await act(async () => {
      renderer = create(
        createElement(Probe, {
          paneId: "pane-1",
          onToolCall: (tc) => observedTools.push(tc),
          deps: {
            fetch: mockFetch,
            createRoom: () => room,
            createLocalAudioTrack: async () => localTrack,
            createAudioContext: () => audioHarness.context,
          },
        })
      );
    });

    await act(async () => {
      await latest!.startCall();
    });

    const sendServerEvent = (evt: Record<string, unknown>, topic = VOICE_DATA_TOPIC) => {
      room.emit(
        RoomEvent.DataReceived,
        encoder.encode(JSON.stringify(evt)),
        undefined,
        undefined,
        topic
      );
    };

    await act(async () => {
      sendServerEvent({ type: "transcript", role: "user", text: "Run git status", isFinal: true });
      sendServerEvent({ type: "state", state: "thinking" });
    });
    expect(latest!.userTranscript).toBe("Run git status");
    expect(latest!.phase).toBe("thinking");

    await act(async () => {
      sendServerEvent({
        type: "tool_call",
        name: "sendMessageToSession",
        args: { message: "git status" },
      });
      sendServerEvent({ type: "transcript", role: "assistant", text: "Running git status." });
      sendServerEvent({ type: "state", state: "speaking" });
    });
    expect(latest!.lastToolCall).toEqual({
      name: "sendMessageToSession",
      args: { message: "git status" },
    });
    expect(observedTools).toHaveLength(1);
    expect(latest!.assistantTranscript).toBe("Running git status.");
    expect(latest!.phase).toBe("speaking");

    await act(async () => {
      sendServerEvent({ type: "error", code: "stt_error", message: "Deepgram glitch" });
    });
    expect(latest!.errorMessage).toBe("Deepgram glitch");
  });

  it("triggers true barge-in on sustained mic RMS during speaking, ignores noise/mute, and restores on new TTS turn", async () => {
    const room = new MockRoom();
    const localTrack = new MockLocalTrack();
    const remoteTrack = new MockRemoteAudioTrack();
    const audioHarness = createMockAudioHarness();
    const encoder = new TextEncoder();
    let nowMs = 1_000;

    const mockFetch = (async () =>
      Response.json({
        token: "jwt-test-token",
        serverUrl: "wss://test.livekit.cloud",
        roomName: "ovis-voice-room-barge",
      })) as unknown as typeof fetch;

    await act(async () => {
      renderer = create(
        createElement(Probe, {
          vad: {
            threshold: 0.05,
            sustainedMs: 75,
            echoGuardMs: 250,
            sampleIntervalMs: 25,
            autoBargeIn: true,
          },
          deps: {
            fetch: mockFetch,
            createRoom: () => room,
            createLocalAudioTrack: async () => localTrack,
            createAudioContext: () => audioHarness.context,
            now: () => nowMs,
          },
        })
      );
    });

    await act(async () => {
      await latest!.startCall();
      room.emit(RoomEvent.TrackSubscribed, remoteTrack);
      room.emit(
        RoomEvent.DataReceived,
        encoder.encode(JSON.stringify({ type: "state", state: "speaking" })),
        undefined,
        undefined,
        VOICE_DATA_TOPIC
      );
    });
    expect(latest!.phase).toBe("speaking");
    expect(remoteTrack.element.muted).toBe(false);

    // Low ambient noise after echo guard must NOT trigger barge-in
    nowMs += 300;
    audioHarness.setRms(0.01);
    for (let i = 0; i < 6; i++) {
      nowMs += 25;
      await act(async () => {
        jest.advanceTimersByTime(25);
      });
    }
    expect(latest!.phase).toBe("speaking");
    expect(remoteTrack.element.muted).toBe(false);
    expect(room.publishedData).toHaveLength(0);

    // While muted, even loud audio must NOT trigger barge-in
    await act(async () => {
      await latest!.toggleMute();
    });
    expect(latest!.muted).toBe(true);
    audioHarness.setRms(0.35);
    for (let i = 0; i < 5; i++) {
      nowMs += 25;
      await act(async () => {
        jest.advanceTimersByTime(25);
      });
    }
    expect(latest!.phase).toBe("speaking");
    expect(latest!.userAudioLevel).toBe(0);
    expect(room.publishedData).toHaveLength(0);

    // Unmute and sustain speech >= 75ms -> immediate barge-in!
    await act(async () => {
      await latest!.toggleMute();
    });
    expect(latest!.muted).toBe(false);
    audioHarness.setRms(0.25);
    for (let i = 0; i < 4; i++) {
      nowMs += 25;
      await act(async () => {
        jest.advanceTimersByTime(25);
      });
    }

    expect(latest!.phase).toBe("listening");
    expect(remoteTrack.element.muted).toBe(true);
    expect(remoteTrack.element.volume).toBe(0);
    expect(remoteTrack.volumes.at(-1)).toBe(0);
    expect(room.publishedData).toContainEqual({
      payload: { type: "barge_in" },
      topic: VOICE_DATA_TOPIC,
      reliable: true,
    });

    // New server TTS speaking turn cleanly restores remote playback
    await act(async () => {
      room.emit(
        RoomEvent.DataReceived,
        encoder.encode(JSON.stringify({ type: "state", state: "speaking" })),
        undefined,
        undefined,
        VOICE_DATA_TOPIC
      );
    });
    expect(latest!.phase).toBe("speaking");
    expect(remoteTrack.element.muted).toBe(false);
    expect(remoteTrack.element.volume).toBe(1);
    expect(remoteTrack.volumes.at(-1)).toBe(1);
  });

  it("sends set_active_pane over ovis-voice data channel when paneId changes while connected", async () => {
    const room = new MockRoom();
    const localTrack = new MockLocalTrack();
    const audioHarness = createMockAudioHarness();

    const mockFetch = (async () =>
      Response.json({
        token: "jwt-test-token",
        serverUrl: "wss://test.livekit.cloud",
        roomName: "ovis-voice-room-pane",
      })) as unknown as typeof fetch;

    const props = (paneId: string): UseLiveKitVoiceOptions => ({
      paneId,
      deps: {
        fetch: mockFetch,
        createRoom: () => room,
        createLocalAudioTrack: async () => localTrack,
        createAudioContext: () => audioHarness.context,
      },
    });

    await act(async () => {
      renderer = create(createElement(Probe, props("pane-1")));
    });
    await act(async () => {
      await latest!.startCall();
    });
    expect(room.publishedData).toEqual([]);

    await act(async () => {
      renderer!.update(createElement(Probe, props("pane-2")));
    });
    expect(room.publishedData).toEqual([
      {
        payload: { type: "set_active_pane", paneId: "pane-2" },
        topic: VOICE_DATA_TOPIC,
        reliable: true,
      },
    ]);
  });

  it("surfaces clear error state when microphone permission is denied", async () => {
    const audioHarness = createMockAudioHarness();
    const notAllowed = new Error("Permission denied by user");
    notAllowed.name = "NotAllowedError";

    await act(async () => {
      renderer = create(
        createElement(Probe, {
          deps: {
            createAudioContext: () => audioHarness.context,
            createLocalAudioTrack: async () => {
              throw notAllowed;
            },
          },
        })
      );
    });

    await act(async () => {
      await latest!.startCall();
    });

    expect(latest!.status).toBe("error");
    expect(latest!.errorMessage).toBe(
      "Microphone permission denied. Allow microphone access in browser settings."
    );
    expect(audioHarness.closed).toBe(true);
  });

  it("endCall disconnects room, stops tracks, closes AudioContext, and calls /api/voice/disconnect", async () => {
    const room = new MockRoom();
    const localTrack = new MockLocalTrack();
    const remoteTrack = new MockRemoteAudioTrack();
    const audioHarness = createMockAudioHarness();
    const disconnectRequests: Array<{ url: string; body: string; keepalive?: boolean }> = [];

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr === "/api/voice/disconnect") {
        disconnectRequests.push({
          url: urlStr,
          body: String(init?.body ?? ""),
          keepalive: init?.keepalive,
        });
        return Response.json({ ok: true, disconnected: true });
      }
      return Response.json({
        token: "jwt-test-token",
        serverUrl: "wss://test.livekit.cloud",
        roomName: "ovis-voice-room-end",
      });
    }) as typeof fetch;

    await act(async () => {
      renderer = create(
        createElement(Probe, {
          deps: {
            fetch: mockFetch,
            createRoom: () => room,
            createLocalAudioTrack: async () => localTrack,
            createAudioContext: () => audioHarness.context,
          },
        })
      );
    });

    await act(async () => {
      await latest!.startCall();
      room.emit(RoomEvent.TrackSubscribed, remoteTrack);
    });

    await act(async () => {
      await latest!.endCall();
    });
    await settle(() => disconnectRequests.length > 0);

    expect(latest!.status).toBe("disconnected");
    expect(latest!.roomName).toBeNull();
    expect(localTrack.stopped).toBe(true);
    expect(localTrack.detached).toBe(true);
    expect(remoteTrack.detached).toBe(true);
    expect(remoteTrack.element.pauseCalls).toBe(1);
    expect(remoteTrack.element.removed).toBe(true);
    expect(room.disconnectCalls).toBe(1);
    expect(audioHarness.closed).toBe(true);
    expect(disconnectRequests).toEqual([
      {
        url: "/api/voice/disconnect",
        body: JSON.stringify({ roomName: "ovis-voice-room-end" }),
        keepalive: true,
      },
    ]);
  });
});
