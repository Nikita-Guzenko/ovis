import { useCallback, useEffect, useRef, useState } from "react";
import {
  Room,
  RoomEvent,
  Track,
  createLocalAudioTrack,
  type AudioCaptureOptions,
  type RoomOptions,
} from "livekit-client";
import { apiFetch } from "./api-request-id.ts";

export const VOICE_DATA_TOPIC = "ovis-voice";
export const DEFAULT_VAD_THRESHOLD = 0.045;
export const DEFAULT_VAD_SUSTAINED_MS = 75;
export const DEFAULT_VAD_ECHO_GUARD_MS = 250;
export const DEFAULT_VAD_SAMPLE_INTERVAL_MS = 25;
const BARGE_IN_SETTLE_MS = 300;
const MIC_PERMISSION_DENIED_MESSAGE =
  "Microphone permission denied. Allow microphone access in browser settings.";

export type LiveKitVoiceStatus = "disconnected" | "connecting" | "connected" | "error";
export type VoicePhase = "listening" | "thinking" | "speaking";

export interface VoiceToolCallInfo {
  name: string;
  args: Record<string, unknown>;
}

export type VoiceDataEvent =
  | { type: "state"; state: VoicePhase }
  | { type: "transcript"; role: "user" | "assistant"; text: string; isFinal?: boolean }
  | { type: "barge_in"; timestamp: number }
  | { type: "tool_call"; name: string; args: Record<string, unknown> }
  | { type: "error"; code: string; message: string };

export interface VoiceTokenResponse {
  token: string;
  serverUrl: string;
  roomName: string;
}

export interface LocalAudioTrackLike {
  mediaStreamTrack?: MediaStreamTrack;
  isMuted?: boolean;
  mute(): Promise<unknown>;
  unmute(): Promise<unknown>;
  stop(): void;
  detach?(): unknown[];
}

export interface RemoteAudioTrackLike {
  kind: Track.Kind | string;
  sid?: string;
  attach(): HTMLMediaElement;
  detach(): HTMLMediaElement[];
  setVolume?(volume: number): void;
}

export interface LocalParticipantLike {
  publishTrack(track: unknown, options?: unknown): Promise<unknown>;
  publishData(
    data: Uint8Array<ArrayBuffer>,
    options?: { reliable?: boolean; topic?: string }
  ): Promise<void>;
}

export interface LiveKitRoomLike {
  localParticipant?: LocalParticipantLike;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  connect(url: string, token: string): Promise<void>;
  disconnect(stopTracks?: boolean): Promise<void>;
  startAudio?(): Promise<void>;
}

export interface AudioAnalyserLike {
  fftSize: number;
  frequencyBinCount?: number;
  getByteTimeDomainData?(array: Uint8Array<ArrayBuffer>): void;
  getFloatTimeDomainData?(array: Float32Array<ArrayBuffer>): void;
  disconnect?(): void;
}

export interface AudioSourceNodeLike {
  connect(destination: AudioAnalyserLike): void;
  disconnect?(): void;
}

export interface AudioContextLike {
  state?: AudioContextState | string;
  resume(): Promise<void>;
  close?(): Promise<void>;
  createAnalyser(): AudioAnalyserLike;
  createMediaStreamSource(stream: MediaStream): AudioSourceNodeLike;
}

export interface LiveKitVoiceDeps {
  fetch?: typeof fetch;
  createRoom?: (options: RoomOptions) => LiveKitRoomLike;
  createLocalAudioTrack?: (options: AudioCaptureOptions) => Promise<LocalAudioTrackLike>;
  createAudioContext?: () => AudioContextLike;
  attachRemoteAudio?: (track: RemoteAudioTrackLike) => HTMLMediaElement | null;
  now?: () => number;
}

export interface VadOptions {
  /** Normalized RMS threshold (0..1) above which speech is detected. */
  threshold?: number;
  /** Sustained speech duration in ms before triggering barge-in. */
  sustainedMs?: number;
  /** Delay in ms after entering "speaking" before VAD can barge in. */
  echoGuardMs?: number;
  /** Interval in ms between RMS/VAD samples. */
  sampleIntervalMs?: number;
  /** Whether client-side raw RMS VAD should automatically trigger barge-in (defaults to false; keyword 'Lewis' on server governs interruption). */
  autoBargeIn?: boolean;
}

export interface UseLiveKitVoiceOptions {
  paneId?: string | null;
  onToolCall?: (toolCall: VoiceToolCallInfo) => void;
  onError?: (message: string) => void;
  deps?: LiveKitVoiceDeps;
  vad?: VadOptions;
}

export interface UseLiveKitVoiceResult {
  status: LiveKitVoiceStatus;
  phase: VoicePhase;
  userTranscript: string;
  assistantTranscript: string;
  lastToolCall: VoiceToolCallInfo | null;
  errorMessage: string | null;
  muted: boolean;
  userAudioLevel: number;
  roomName: string | null;
  startCall: () => Promise<void>;
  endCall: () => Promise<void>;
  toggleMute: () => Promise<void>;
  triggerBargeIn: () => void;
  sendBargeIn: () => void;
}

/**
 * Compute normalized RMS amplitude in [0, 1] from Web Audio time-domain samples.
 */
export function computeRmsFromTimeDomain(samples: Uint8Array | Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  if (samples instanceof Float32Array) {
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i] ?? 0;
      sumSq += s * s;
    }
  } else {
    for (let i = 0; i < samples.length; i++) {
      const s = ((samples[i] ?? 128) - 128) / 128;
      sumSq += s * s;
    }
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

/**
 * Deterministic client-side VAD state machine for instant barge-in detection.
 */
export class LocalVadDetector {
  private readonly threshold: number;
  private readonly sustainedMs: number;
  private readonly echoGuardMs: number;
  private readonly defaultStepMs: number;

  private speakingEnteredAt: number | null = null;
  private sustainedSpeechMs = 0;
  private lastTimestampMs: number | null = null;
  private triggeredThisTurn = false;

  constructor(options: VadOptions = {}) {
    this.threshold = options.threshold ?? DEFAULT_VAD_THRESHOLD;
    this.sustainedMs = options.sustainedMs ?? DEFAULT_VAD_SUSTAINED_MS;
    this.echoGuardMs = options.echoGuardMs ?? DEFAULT_VAD_ECHO_GUARD_MS;
    this.defaultStepMs = options.sampleIntervalMs ?? DEFAULT_VAD_SAMPLE_INTERVAL_MS;
  }

  setPhase(phase: VoicePhase, nowMs: number): void {
    if (phase === "speaking") {
      this.speakingEnteredAt = nowMs;
      this.sustainedSpeechMs = 0;
      this.triggeredThisTurn = false;
      this.lastTimestampMs = nowMs;
      return;
    }
    this.speakingEnteredAt = null;
    this.sustainedSpeechMs = 0;
    this.triggeredThisTurn = false;
    this.lastTimestampMs = nowMs;
  }

  evaluate(params: { rms: number; phase: VoicePhase; muted: boolean; nowMs: number }): boolean {
    const { rms, phase, muted, nowMs } = params;
    const dt =
      this.lastTimestampMs !== null ? Math.max(0, nowMs - this.lastTimestampMs) : this.defaultStepMs;
    this.lastTimestampMs = nowMs;

    if (muted || phase !== "speaking" || this.triggeredThisTurn) {
      this.sustainedSpeechMs = 0;
      return false;
    }

    if (this.speakingEnteredAt === null) {
      this.speakingEnteredAt = nowMs;
    }

    if (nowMs - this.speakingEnteredAt < this.echoGuardMs) {
      this.sustainedSpeechMs = 0;
      return false;
    }

    if (rms >= this.threshold) {
      this.sustainedSpeechMs += dt > 0 ? dt : this.defaultStepMs;
      if (this.sustainedSpeechMs >= this.sustainedMs) {
        this.triggeredThisTurn = true;
        this.sustainedSpeechMs = 0;
        return true;
      }
      return false;
    }

    this.sustainedSpeechMs = 0;
    return false;
  }

  reset(): void {
    this.speakingEnteredAt = null;
    this.sustainedSpeechMs = 0;
    this.lastTimestampMs = null;
    this.triggeredThisTurn = false;
  }
}

export function encodeVoicePacket(packet: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(new TextEncoder().encode(JSON.stringify(packet)));
}

export function parseVoiceDataEvent(payload: Uint8Array): VoiceDataEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  switch (obj.type) {
    case "state":
      if (obj.state === "listening" || obj.state === "thinking" || obj.state === "speaking") {
        return { type: "state", state: obj.state };
      }
      return null;
    case "transcript":
      if ((obj.role === "user" || obj.role === "assistant") && typeof obj.text === "string") {
        return {
          type: "transcript",
          role: obj.role,
          text: obj.text,
          isFinal: typeof obj.isFinal === "boolean" ? obj.isFinal : undefined,
        };
      }
      return null;
    case "barge_in":
      return {
        type: "barge_in",
        timestamp: typeof obj.timestamp === "number" ? obj.timestamp : Date.now(),
      };
    case "tool_call":
      if (typeof obj.name === "string") {
        const args =
          obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)
            ? (obj.args as Record<string, unknown>)
            : {};
        return { type: "tool_call", name: obj.name, args };
      }
      return null;
    case "error":
      if (typeof obj.message === "string") {
        return {
          type: "error",
          code: typeof obj.code === "string" ? obj.code : "voice_error",
          message: obj.message,
        };
      }
      return null;
    default:
      return null;
  }
}

export function formatMicError(error: unknown): string {
  const errObj = error as { name?: string; message?: string } | null;
  const name = typeof errObj?.name === "string" ? errObj.name : "";
  const message = error instanceof Error ? error.message : typeof errObj?.message === "string" ? errObj.message : "";

  if (
    name === "NotAllowedError" ||
    name === "PermissionDeniedError" ||
    /permission|not allowed|denied/i.test(message)
  ) {
    return MIC_PERMISSION_DENIED_MESSAGE;
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone found. Connect a microphone and try again.";
  }
  return message || "Could not start voice call.";
}

function defaultCreateAudioContext(): AudioContextLike | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return AudioCtx ? (new AudioCtx() as unknown as AudioContextLike) : null;
}

function buildTokenUrl(paneId?: string | null): string {
  const trimmed = paneId?.trim();
  if (!trimmed) return "/api/voice/token";
  return `/api/voice/token?paneId=${encodeURIComponent(trimmed)}`;
}

interface AttachedRemoteAudio {
  track: RemoteAudioTrackLike;
  element: HTMLMediaElement | null;
}

/**
 * LiveKit WebRTC voice hook with client-side VAD barge-in and Ovis data-channel sync.
 */
export function useLiveKitVoice(options: UseLiveKitVoiceOptions = {}): UseLiveKitVoiceResult {
  const { paneId, onToolCall, onError, deps, vad: vadOptions } = options;

  const [status, setStatus] = useState<LiveKitVoiceStatus>("disconnected");
  const [phase, setPhase] = useState<VoicePhase>("listening");
  const [userTranscript, setUserTranscript] = useState("");
  const [assistantTranscript, setAssistantTranscript] = useState("");
  const [lastToolCall, setLastToolCall] = useState<VoiceToolCallInfo | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [userAudioLevel, setUserAudioLevel] = useState(0);
  const [roomName, setRoomName] = useState<string | null>(null);

  const statusRef = useRef<LiveKitVoiceStatus>("disconnected");
  const phaseRef = useRef<VoicePhase>("listening");
  const mutedRef = useRef(false);
  const roomNameRef = useRef<string | null>(null);
  const lastSentPaneIdRef = useRef<string | null>(null);
  const callGenRef = useRef(0);
  const bargeInMutedRef = useRef(false);
  const bargeInSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const roomRef = useRef<LiveKitRoomLike | null>(null);
  const localTrackRef = useRef<LocalAudioTrackLike | null>(null);
  const remoteTracksRef = useRef<Set<AttachedRemoteAudio>>(new Set());
  const audioContextRef = useRef<AudioContextLike | null>(null);
  const sourceNodeRef = useRef<AudioSourceNodeLike | null>(null);
  const analyserRef = useRef<AudioAnalyserLike | null>(null);
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const roomCleanupRef = useRef<(() => void) | null>(null);

  const onToolCallRef = useRef(onToolCall);
  onToolCallRef.current = onToolCall;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const paneIdRef = useRef(paneId);
  paneIdRef.current = paneId;

  const vadRef = useRef<LocalVadDetector | null>(null);
  if (!vadRef.current) {
    vadRef.current = new LocalVadDetector(vadOptions);
  }

  const now = useCallback(() => depsRef.current?.now?.() ?? Date.now(), []);

  const updateStatus = useCallback((next: LiveKitVoiceStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const updatePhase = useCallback(
    (next: VoicePhase) => {
      if (phaseRef.current !== next) {
        vadRef.current?.setPhase(next, now());
      }
      phaseRef.current = next;
      setPhase(next);
    },
    [now]
  );

  const setRemotePlaybackMuted = useCallback((shouldMute: boolean) => {
    bargeInMutedRef.current = shouldMute;
    for (const entry of remoteTracksRef.current) {
      try {
        entry.track.setVolume?.(shouldMute ? 0 : 1);
      } catch {
        // Ignore volume errors during track teardown
      }
      if (entry.element) {
        entry.element.muted = shouldMute;
        entry.element.volume = shouldMute ? 0 : 1;
      }
    }
  }, []);

  const clearBargeInSettleTimer = useCallback(() => {
    if (bargeInSettleTimerRef.current !== null) {
      clearTimeout(bargeInSettleTimerRef.current);
      bargeInSettleTimerRef.current = null;
    }
  }, []);

  const schedulePlaybackRestore = useCallback(() => {
    if (!bargeInMutedRef.current) return;
    clearBargeInSettleTimer();
    bargeInSettleTimerRef.current = setTimeout(() => {
      bargeInSettleTimerRef.current = null;
      setRemotePlaybackMuted(false);
    }, BARGE_IN_SETTLE_MS);
  }, [clearBargeInSettleTimer, setRemotePlaybackMuted]);

  const publishVoicePacket = useCallback((packet: Record<string, unknown>) => {
    const lp = roomRef.current?.localParticipant;
    if (!lp) return;
    try {
      void lp
        .publishData(encodeVoicePacket(packet), { reliable: true, topic: VOICE_DATA_TOPIC })
        .catch(() => {});
    } catch {
      // Ignore publish errors during teardown
    }
  }, []);

  const triggerBargeIn = useCallback(() => {
    clearBargeInSettleTimer();
    setRemotePlaybackMuted(true);
    updatePhase("listening");
    if (roomRef.current && statusRef.current === "connected") {
      publishVoicePacket({ type: "barge_in" });
    }
  }, [clearBargeInSettleTimer, publishVoicePacket, setRemotePlaybackMuted, updatePhase]);

  const teardownMediaAndRoom = useCallback(async () => {
    clearBargeInSettleTimer();
    bargeInMutedRef.current = false;

    if (vadTimerRef.current !== null) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
    vadRef.current?.reset();

    try {
      sourceNodeRef.current?.disconnect?.();
    } catch {
      // Ignore Web Audio disconnect errors
    }
    sourceNodeRef.current = null;

    try {
      analyserRef.current?.disconnect?.();
    } catch {
      // Ignore analyser disconnect errors
    }
    analyserRef.current = null;

    if (audioContextRef.current) {
      try {
        await audioContextRef.current.close?.();
      } catch {
        // Ignore AudioContext close errors
      }
      audioContextRef.current = null;
    }

    if (localTrackRef.current) {
      try {
        localTrackRef.current.stop();
        localTrackRef.current.detach?.();
      } catch {
        // Ignore local track stop errors
      }
      localTrackRef.current = null;
    }

    for (const entry of remoteTracksRef.current) {
      try {
        entry.track.detach();
      } catch {
        // Ignore remote detach errors
      }
      if (entry.element) {
        try {
          entry.element.pause?.();
          entry.element.srcObject = null;
          entry.element.remove?.();
        } catch {
          // Ignore element cleanup errors
        }
      }
    }
    remoteTracksRef.current.clear();

    roomCleanupRef.current?.();
    roomCleanupRef.current = null;

    if (roomRef.current) {
      const activeRoom = roomRef.current;
      roomRef.current = null;
      try {
        await activeRoom.disconnect(true);
      } catch {
        // Ignore disconnect errors
      }
    }
  }, [clearBargeInSettleTimer]);

  const startVadMonitor = useCallback(
    (track: LocalAudioTrackLike, audioCtx: AudioContextLike | null) => {
      if (!audioCtx || !track.mediaStreamTrack || typeof MediaStream === "undefined") return;
      try {
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        const stream = new MediaStream([track.mediaStreamTrack]);
        const source = audioCtx.createMediaStreamSource(stream);
        source.connect(analyser);

        sourceNodeRef.current = source;
        analyserRef.current = analyser;

        const floatBuffer = analyser.getFloatTimeDomainData
          ? new Float32Array(analyser.fftSize)
          : null;
        const byteBuffer = new Uint8Array(analyser.fftSize);
        const intervalMs = vadOptions?.sampleIntervalMs ?? DEFAULT_VAD_SAMPLE_INTERVAL_MS;

        vadTimerRef.current = setInterval(() => {
          if (statusRef.current !== "connected") return;
          if (mutedRef.current) {
            setUserAudioLevel(0);
            return;
          }

          let rms = 0;
          if (floatBuffer && analyser.getFloatTimeDomainData) {
            analyser.getFloatTimeDomainData(floatBuffer);
            rms = computeRmsFromTimeDomain(floatBuffer);
          } else if (analyser.getByteTimeDomainData) {
            analyser.getByteTimeDomainData(byteBuffer);
            rms = computeRmsFromTimeDomain(byteBuffer);
          }

          setUserAudioLevel(rms);
          const shouldBargeIn =
            Boolean(vadOptions?.autoBargeIn) &&
            Boolean(
              vadRef.current?.evaluate({
                rms,
                phase: phaseRef.current,
                muted: mutedRef.current,
                nowMs: now(),
              })
            );
          if (shouldBargeIn) {
            triggerBargeIn();
          }
        }, intervalMs);
      } catch {
        // Gracefully degrade if Web Audio analyser cannot attach in this environment
      }
    },
    [now, triggerBargeIn, vadOptions?.sampleIntervalMs]
  );

  const attachRemoteAudioTrack = useCallback(
    (track: RemoteAudioTrackLike) => {
      if (track.kind !== Track.Kind.Audio && track.kind !== "audio") return;
      for (const existing of remoteTracksRef.current) {
        if (existing.track === track) return;
      }

      const customAttach = depsRef.current?.attachRemoteAudio;
      const element = customAttach ? customAttach(track) : track.attach();
      if (element) {
        element.autoplay = true;
        (element as HTMLMediaElement & { playsInline?: boolean }).playsInline = true;
        element.muted = bargeInMutedRef.current;
        element.volume = bargeInMutedRef.current ? 0 : 1;
        if (typeof element.play === "function") {
          void Promise.resolve(element.play()).catch(() => {});
        }
      }
      try {
        track.setVolume?.(bargeInMutedRef.current ? 0 : 1);
      } catch {
        // Ignore volume errors
      }
      remoteTracksRef.current.add({ track, element });
    },
    []
  );

  const detachRemoteAudioTrack = useCallback((track: RemoteAudioTrackLike) => {
    for (const entry of remoteTracksRef.current) {
      if (entry.track !== track) continue;
      remoteTracksRef.current.delete(entry);
      try {
        track.detach();
      } catch {
        // Ignore detach errors
      }
      if (entry.element) {
        try {
          entry.element.pause?.();
          entry.element.srcObject = null;
          entry.element.remove?.();
        } catch {
          // Ignore element cleanup errors
        }
      }
    }
  }, []);

  const handleServerEvent = useCallback(
    (event: VoiceDataEvent) => {
      switch (event.type) {
        case "state":
          if (event.state === "speaking") {
            clearBargeInSettleTimer();
            setRemotePlaybackMuted(false);
          } else if (event.state === "listening" && bargeInMutedRef.current) {
            schedulePlaybackRestore();
          }
          updatePhase(event.state);
          break;
        case "transcript":
          if (event.role === "user") {
            setUserTranscript(event.text);
          } else {
            setAssistantTranscript(event.text);
          }
          break;
        case "tool_call": {
          const info: VoiceToolCallInfo = { name: event.name, args: event.args };
          setLastToolCall(info);
          onToolCallRef.current?.(info);
          break;
        }
        case "barge_in":
          setRemotePlaybackMuted(true);
          schedulePlaybackRestore();
          updatePhase("listening");
          break;
        case "error":
          setErrorMessage(event.message);
          onErrorRef.current?.(event.message);
          break;
      }
    },
    [clearBargeInSettleTimer, schedulePlaybackRestore, setRemotePlaybackMuted, updatePhase]
  );

  const endCall = useCallback(async () => {
    callGenRef.current += 1;
    const activeRoomName = roomNameRef.current;
    roomNameRef.current = null;
    lastSentPaneIdRef.current = null;

    await teardownMediaAndRoom();

    mutedRef.current = false;
    setMuted(false);
    setUserAudioLevel(0);
    setRoomName(null);
    setErrorMessage(null);
    updatePhase("listening");
    updateStatus("disconnected");

    if (activeRoomName) {
      const fetchFn = depsRef.current?.fetch ?? apiFetch;
      try {
        await fetchFn("/api/voice/disconnect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ roomName: activeRoomName }),
          keepalive: true,
        });
      } catch {
        // Ignore network errors during call teardown
      }
    }
  }, [teardownMediaAndRoom, updatePhase, updateStatus]);

  const startCall = useCallback(async () => {
    if (statusRef.current === "connecting" || statusRef.current === "connected") {
      return;
    }

    const gen = ++callGenRef.current;
    await teardownMediaAndRoom();

    setErrorMessage(null);
    setUserTranscript("");
    setAssistantTranscript("");
    setLastToolCall(null);
    mutedRef.current = false;
    setMuted(false);
    setUserAudioLevel(0);
    setRoomName(null);
    roomNameRef.current = null;
    updatePhase("listening");
    updateStatus("connecting");

    // Unlock Web Audio synchronously inside the user click gesture (required for iOS/macOS Safari).
    let audioCtx: AudioContextLike | null = null;
    try {
      audioCtx = depsRef.current?.createAudioContext
        ? depsRef.current.createAudioContext()
        : defaultCreateAudioContext();
      audioContextRef.current = audioCtx;
      if (audioCtx) {
        void Promise.resolve(audioCtx.resume()).catch(() => {});
      }
    } catch {
      audioCtx = null;
    }

    if (
      typeof window !== "undefined" &&
      window.isSecureContext === false &&
      !depsRef.current?.createLocalAudioTrack
    ) {
      await teardownMediaAndRoom();
      const msg = "Microphone requires HTTPS.";
      setErrorMessage(msg);
      updateStatus("error");
      onErrorRef.current?.(msg);
      return;
    }

    let localTrack: LocalAudioTrackLike;
    try {
      const createTrack = depsRef.current?.createLocalAudioTrack ?? createLocalAudioTrack;
      localTrack = await createTrack({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
    } catch (error) {
      if (gen !== callGenRef.current) return;
      await teardownMediaAndRoom();
      const msg = formatMicError(error);
      setErrorMessage(msg);
      updateStatus("error");
      onErrorRef.current?.(msg);
      return;
    }

    if (gen !== callGenRef.current) {
      localTrack.stop();
      return;
    }
    localTrackRef.current = localTrack;

    const initialPaneId = paneIdRef.current?.trim() || null;
    let tokenPayload: VoiceTokenResponse;
    try {
      const fetchFn = depsRef.current?.fetch ?? apiFetch;
      const response = await fetchFn(buildTokenUrl(initialPaneId));
      if (!response.ok) {
        let serverMessage = `Voice token request failed (${response.status})`;
        try {
          const errJson = (await response.json()) as { error?: { message?: string } };
          if (errJson?.error?.message) serverMessage = errJson.error.message;
        } catch {
          // Keep HTTP status message
        }
        throw new Error(serverMessage);
      }
      tokenPayload = (await response.json()) as VoiceTokenResponse;
      if (!tokenPayload?.token || !tokenPayload?.serverUrl || !tokenPayload?.roomName) {
        throw new Error("Invalid voice token response from server.");
      }
    } catch (error) {
      if (gen !== callGenRef.current) return;
      await teardownMediaAndRoom();
      const msg = error instanceof Error ? error.message : "Could not fetch voice token.";
      setErrorMessage(msg);
      updateStatus("error");
      onErrorRef.current?.(msg);
      return;
    }

    if (gen !== callGenRef.current) return;

    const roomOpts: RoomOptions = { adaptiveStream: false, dynacast: true };
    const room = depsRef.current?.createRoom
      ? depsRef.current.createRoom(roomOpts)
      : (new Room(roomOpts) as unknown as LiveKitRoomLike);
    roomRef.current = room;

    const onTrackSubscribed = (track: RemoteAudioTrackLike) => {
      if (gen !== callGenRef.current) return;
      attachRemoteAudioTrack(track);
    };

    const onTrackUnsubscribed = (track: RemoteAudioTrackLike) => {
      detachRemoteAudioTrack(track);
    };

    const onDataReceived = (
      payload: Uint8Array,
      _participant?: unknown,
      _kind?: unknown,
      topic?: string
    ) => {
      if (gen !== callGenRef.current) return;
      if (topic && topic !== VOICE_DATA_TOPIC) return;
      const event = parseVoiceDataEvent(payload);
      if (event) {
        handleServerEvent(event);
      }
    };

    const onRoomDisconnected = () => {
      if (gen !== callGenRef.current) return;
      roomNameRef.current = null;
      lastSentPaneIdRef.current = null;
      void teardownMediaAndRoom().then(() => {
        if (gen !== callGenRef.current) return;
        mutedRef.current = false;
        setMuted(false);
        setUserAudioLevel(0);
        setRoomName(null);
        updatePhase("listening");
        if (statusRef.current !== "error") {
          updateStatus("disconnected");
        }
      });
    };

    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    room.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
    room.on(RoomEvent.DataReceived, onDataReceived);
    room.on(RoomEvent.Disconnected, onRoomDisconnected);
    roomCleanupRef.current = () => {
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
      room.off(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
      room.off(RoomEvent.DataReceived, onDataReceived);
      room.off(RoomEvent.Disconnected, onRoomDisconnected);
    };

    try {
      await room.connect(tokenPayload.serverUrl, tokenPayload.token);
      if (gen !== callGenRef.current) {
        await teardownMediaAndRoom();
        return;
      }
      await room.startAudio?.().catch(() => {});
      await room.localParticipant?.publishTrack(localTrack);
      if (gen !== callGenRef.current) {
        await teardownMediaAndRoom();
        return;
      }
    } catch (error) {
      if (gen !== callGenRef.current) return;
      await teardownMediaAndRoom();
      const msg = error instanceof Error ? error.message : "Failed to connect to voice room.";
      setErrorMessage(msg);
      updateStatus("error");
      onErrorRef.current?.(msg);
      return;
    }

    roomNameRef.current = tokenPayload.roomName;
    lastSentPaneIdRef.current = initialPaneId;
    setRoomName(tokenPayload.roomName);
    updateStatus("connected");
    startVadMonitor(localTrack, audioCtx);
  }, [
    attachRemoteAudioTrack,
    detachRemoteAudioTrack,
    handleServerEvent,
    startVadMonitor,
    teardownMediaAndRoom,
    updatePhase,
    updateStatus,
  ]);

  const toggleMute = useCallback(async () => {
    const track = localTrackRef.current;
    const nextMuted = !mutedRef.current;
    if (track) {
      if (nextMuted) {
        await track.mute();
      } else {
        await track.unmute();
      }
    }
    mutedRef.current = nextMuted;
    setMuted(nextMuted);
    if (nextMuted) {
      setUserAudioLevel(0);
    }
  }, []);

  useEffect(() => {
    if (status !== "connected") return;
    const normalized = paneId?.trim() || null;
    if (!normalized || normalized === lastSentPaneIdRef.current) return;
    lastSentPaneIdRef.current = normalized;
    publishVoicePacket({ type: "set_active_pane", paneId: normalized });
  }, [paneId, status, publishVoicePacket]);

  useEffect(() => {
    return () => {
      callGenRef.current += 1;
      void teardownMediaAndRoom();
    };
  }, [teardownMediaAndRoom]);

  return {
    status,
    phase,
    userTranscript,
    assistantTranscript,
    lastToolCall,
    errorMessage,
    muted,
    userAudioLevel,
    roomName,
    startCall,
    endCall,
    toggleMute,
    triggerBargeIn,
    sendBargeIn: triggerBargeIn,
  };
}
