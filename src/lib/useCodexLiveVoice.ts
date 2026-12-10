import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "./api-request-id.ts";
import type {
  LiveKitVoiceStatus,
  UseLiveKitVoiceResult,
  VoicePhase,
  VoiceToolCallInfo,
} from "./useLiveKitVoice.ts";

const EVENTS_DATA_CHANNEL = "oai-events";
const METER_INTERVAL_MS = 60;
const MIC_PERMISSION_DENIED_MESSAGE =
  "Microphone permission denied. Allow microphone access in browser settings.";

export interface CodexLiveStartResponse {
  sessionId: string;
  sdp: string;
  voice?: string;
  model?: string;
  planType?: string | null;
}

export interface CodexLiveVoiceDeps {
  fetch?: typeof fetch;
  createPeerConnection?: () => RTCPeerConnection;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createEventSource?: (url: string) => EventSource;
  createAudioElement?: () => HTMLAudioElement;
}

export interface UseCodexLiveVoiceOptions {
  paneId?: string | null;
  voice?: string | null;
  deps?: CodexLiveVoiceDeps;
  onUnavailable?: () => void;
}

function classifyError(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  const msg = error instanceof Error ? error.message : String(error ?? "Voice connection error");
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || /permission denied|not allowed/i.test(msg)) {
    return MIC_PERMISSION_DENIED_MESSAGE;
  }
  return msg || "Voice connection error";
}

function computeMeterLevel(analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sum += s * s;
  }
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return Math.min(1, rms * 2.5);
}

/**
 * Direct browser WebRTC hook for OpenAI ChatGPT Live Voice via Ovis's local `codex app-server` bridge.
 * Audio flows peer-to-peer between browser earbuds and OpenAI WebRTC while Ovis handles SDP signaling,
 * Lewis dynamic tools, proactive pane alerts, and live transcripts over SSE.
 */
export function useCodexLiveVoice(options: UseCodexLiveVoiceOptions = {}): UseLiveKitVoiceResult {
  const [status, setStatus] = useState<LiveKitVoiceStatus>("disconnected");
  const [phase, setPhase] = useState<VoicePhase>("listening");
  const [userTranscript, setUserTranscript] = useState("");
  const [assistantTranscript, setAssistantTranscript] = useState("");
  const [lastToolCall, setLastToolCall] = useState<VoiceToolCallInfo | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [userAudioLevel, setUserAudioLevel] = useState(0);
  const [roomName, setRoomName] = useState<string | null>(null);

  const peerRef = useRef<RTCPeerConnection | null>(null);
  const channelRef = useRef<RTCDataChannel | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const statusRef = useRef<LiveKitVoiceStatus>("disconnected");
  const phaseRef = useRef<VoicePhase>("listening");
  const mutedRef = useRef(false);
  const paneIdRef = useRef<string | null>(options.paneId ?? null);
  const voiceRef = useRef<string | null>(options.voice ?? null);
  const depsRef = useRef<CodexLiveVoiceDeps | undefined>(options.deps);
  const onUnavailableRef = useRef<(() => void) | undefined>(options.onUnavailable);
  const currentReplyTurnRef = useRef<string | null>(null);
  const silencedTurnRef = useRef<string | null>(null);
  const silenceNextReplyRef = useRef(false);
  const mountedRef = useRef(true);
  const connectGenRef = useRef(0);
  const telemetryCleanupsRef = useRef<Array<() => void>>([]);

  depsRef.current = options.deps;
  voiceRef.current = options.voice ?? null;
  onUnavailableRef.current = options.onUnavailable;

  const reportTelemetry = useCallback((
    sessionId: string | null,
    kind:
      | "webrtc_state"
      | "ice_state"
      | "mic_ended"
      | "mic_muted"
      | "visibility_hidden"
      | "visibility_visible"
      | "sse_error"
      | "start_failed"
      | "user_hangup",
    extra?: { state?: string; detail?: string }
  ) => {
    if (!sessionId) return;
    const fetchFn = depsRef.current?.fetch ?? apiFetch;
    const visibility: "visible" | "hidden" | "unknown" =
      typeof document === "undefined"
        ? "unknown"
        : document.visibilityState === "hidden"
          ? "hidden"
          : document.visibilityState === "visible"
            ? "visible"
            : "unknown";
    const online = typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
      ? navigator.onLine
      : undefined;
    try {
      void fetchFn("/api/voice/codex-live/telemetry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          sessionId,
          kind,
          ...(extra?.state ? { state: extra.state } : {}),
          ...(extra?.detail ? { detail: extra.detail } : {}),
          visibility,
          ...(online !== undefined ? { online } : {}),
        }),
      }).catch(() => {});
    } catch {
      // Best-effort diagnostics only
    }
  }, []);

  const setStatusSafe = useCallback((next: LiveKitVoiceStatus) => {
    statusRef.current = next;
    if (mountedRef.current) setStatus(next);
  }, []);

  const setPhaseSafe = useCallback((next: VoicePhase) => {
    phaseRef.current = next;
    if (mountedRef.current) setPhase(next);
  }, []);

  const cleanupResources = useCallback(async (notifyServer: boolean) => {
    if (meterTimerRef.current) {
      clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }

    const cleanups = telemetryCleanupsRef.current.splice(0);
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }

    const activeSessionId = sessionIdRef.current;
    sessionIdRef.current = null;

    if (eventSourceRef.current) {
      try { eventSourceRef.current.close(); } catch { /* ignore */ }
      eventSourceRef.current = null;
    }

    if (channelRef.current) {
      try { channelRef.current.close(); } catch { /* ignore */ }
      channelRef.current = null;
    }

    if (peerRef.current) {
      try { peerRef.current.close(); } catch { /* ignore */ }
      peerRef.current = null;
    }

    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      micStreamRef.current = null;
    }

    if (audioElRef.current) {
      try {
        audioElRef.current.pause();
        audioElRef.current.srcObject = null;
        audioElRef.current.remove();
      } catch { /* ignore */ }
      audioElRef.current = null;
    }

    if (audioCtxRef.current) {
      try { await audioCtxRef.current.close(); } catch { /* ignore */ }
      audioCtxRef.current = null;
    }

    currentReplyTurnRef.current = null;
    silencedTurnRef.current = null;
    silenceNextReplyRef.current = false;

    if (notifyServer && activeSessionId) {
      const fetchFn = depsRef.current?.fetch ?? apiFetch;
      try {
        await fetchFn("/api/voice/codex-live/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: activeSessionId }),
        });
      } catch {
        // Best-effort server cleanup
      }
    }
  }, []);

  const endCall = useCallback(async () => {
    connectGenRef.current += 1;
    reportTelemetry(sessionIdRef.current, "user_hangup");
    await cleanupResources(true);
    mutedRef.current = false;
    if (mountedRef.current) {
      setStatusSafe("disconnected");
      setPhaseSafe("listening");
      setMuted(false);
      setUserAudioLevel(0);
      setRoomName(null);
      setErrorMessage(null);
      setLastToolCall(null);
    }
  }, [cleanupResources, reportTelemetry, setPhaseSafe, setStatusSafe]);

  const triggerBargeIn = useCallback(() => {
    if (statusRef.current !== "connected") return;
    if (phaseRef.current === "speaking") {
      silencedTurnRef.current = currentReplyTurnRef.current;
    } else if (phaseRef.current === "thinking") {
      silenceNextReplyRef.current = true;
    }
    if (audioElRef.current) {
      audioElRef.current.muted = true;
    }
    setPhaseSafe("listening");
  }, [setPhaseSafe]);

  const toggleMute = useCallback(async () => {
    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getAudioTracks()) {
        track.enabled = !nextMuted;
      }
    }
    if (mountedRef.current) {
      setMuted(nextMuted);
      if (nextMuted) setUserAudioLevel(0);
    }
  }, []);

  const handleDataChannelMessage = useCallback((rawData: unknown) => {
    if (typeof rawData !== "string") return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof event.type === "string" ? event.type : "";
    const turn = event.turn && typeof event.turn === "object" ? (event.turn as Record<string, unknown>) : null;
    if (!turn || typeof turn.id !== "string" || typeof turn.role !== "string") return;

    if (type === "turn.created" && turn.role === "user") {
      silenceNextReplyRef.current = false;
      if (silencedTurnRef.current === null && audioElRef.current) {
        audioElRef.current.muted = false;
      }
      setPhaseSafe("listening");
    } else if (type === "turn.done" && turn.role === "user") {
      if (phaseRef.current !== "speaking") setPhaseSafe("thinking");
    } else if (type === "turn.created" && turn.role === "assistant") {
      currentReplyTurnRef.current = turn.id;
      if (silenceNextReplyRef.current) {
        silenceNextReplyRef.current = false;
        silencedTurnRef.current = turn.id;
        return;
      }
      if (audioElRef.current) audioElRef.current.muted = false;
      setPhaseSafe("speaking");
    } else if (type === "turn.done" && turn.role === "assistant") {
      if (silencedTurnRef.current === turn.id) {
        silencedTurnRef.current = null;
        if (audioElRef.current) audioElRef.current.muted = false;
        return;
      }
      if (phaseRef.current === "speaking") setPhaseSafe("listening");
    }
  }, [setPhaseSafe]);

  const startCall = useCallback(async () => {
    if (statusRef.current === "connecting" || statusRef.current === "connected") return;
    const myGen = ++connectGenRef.current;

    if (mountedRef.current) {
      setStatusSafe("connecting");
      setPhaseSafe("listening");
      setErrorMessage(null);
      setUserTranscript("");
      setAssistantTranscript("");
      setLastToolCall(null);
      setUserAudioLevel(0);
    }

    const fetchFn = depsRef.current?.fetch ?? apiFetch;

    try {
      // Create and prime the audio playback element inside the user gesture for iOS Safari.
      const audioEl = depsRef.current?.createAudioElement
        ? depsRef.current.createAudioElement()
        : document.createElement("audio");
      audioEl.autoplay = true;
      (audioEl as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      audioEl.setAttribute?.("playsinline", "true");
      audioEl.style.display = "none";
      if (typeof document !== "undefined" && document.body && !audioEl.parentNode) {
        document.body.appendChild(audioEl);
      }
      audioElRef.current = audioEl;

      const getUserMedia = depsRef.current?.getUserMedia
        ?? ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints));
      const micStream = await getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      if (!mountedRef.current || connectGenRef.current !== myGen) {
        for (const t of micStream.getTracks()) t.stop();
        return;
      }

      micStreamRef.current = micStream;
      mutedRef.current = false;
      for (const track of micStream.getAudioTracks()) {
        track.enabled = true;
        const onEnded = () => {
          if (connectGenRef.current !== myGen) return;
          reportTelemetry(sessionIdRef.current, "mic_ended", { state: track.readyState, detail: track.label || undefined });
        };
        const onMute = () => {
          if (connectGenRef.current !== myGen || mutedRef.current) return;
          reportTelemetry(sessionIdRef.current, "mic_muted", { state: track.readyState });
        };
        track.addEventListener?.("ended", onEnded);
        track.addEventListener?.("mute", onMute);
        telemetryCleanupsRef.current.push(() => {
          track.removeEventListener?.("ended", onEnded);
          track.removeEventListener?.("mute", onMute);
        });
      }

      const peer = depsRef.current?.createPeerConnection
        ? depsRef.current.createPeerConnection()
        : new RTCPeerConnection();
      peerRef.current = peer;

      for (const track of micStream.getAudioTracks()) {
        peer.addTrack(track, micStream);
      }

      peer.addEventListener("track", (event: RTCTrackEvent) => {
        const [stream] = event.streams;
        if (!stream || !audioElRef.current) return;
        audioElRef.current.srcObject = stream;
        void audioElRef.current.play?.().catch(() => {});
      });

      peer.addEventListener("connectionstatechange", () => {
        if (connectGenRef.current !== myGen) return;
        const state = peer.connectionState;
        if (state === "disconnected" || state === "failed" || state === "closed") {
          reportTelemetry(sessionIdRef.current, "webrtc_state", { state });
        }
        if (state === "failed" || state === "closed") {
          void cleanupResources(true).then(() => {
            if (mountedRef.current && statusRef.current === "connected") {
              setStatusSafe("error");
              setErrorMessage("Live voice WebRTC connection dropped.");
            }
          });
        }
      });

      peer.addEventListener("iceconnectionstatechange", () => {
        if (connectGenRef.current !== myGen) return;
        const iceState = peer.iceConnectionState;
        if (iceState === "disconnected" || iceState === "failed" || iceState === "closed") {
          reportTelemetry(sessionIdRef.current, "ice_state", { state: iceState });
        }
      });

      const dataChannel = peer.createDataChannel(EVENTS_DATA_CHANNEL);
      channelRef.current = dataChannel;
      dataChannel.addEventListener("message", (ev: MessageEvent) => {
        handleDataChannelMessage(ev.data);
      });

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const offerSdp = peer.localDescription?.sdp || offer.sdp;
      if (!offerSdp) {
        throw new Error("Browser failed to generate WebRTC SDP offer.");
      }

      const startResp = await fetchFn("/api/voice/codex-live/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sdp: offerSdp,
          voice: voiceRef.current || undefined,
          paneId: paneIdRef.current || undefined,
        }),
      });

      if (!startResp.ok) {
        let code = "";
        let msg = `Codex Live voice start failed (HTTP ${startResp.status})`;
        try {
          const errJson = (await startResp.json()) as { error?: { code?: string; message?: string } };
          code = errJson.error?.code ?? "";
          if (errJson.error?.message) msg = errJson.error.message;
        } catch { /* ignore */ }
        if (startResp.status === 503 || code === "codex_live_unavailable") {
          await cleanupResources(false);
          if (mountedRef.current && connectGenRef.current === myGen) {
            setStatusSafe("disconnected");
            onUnavailableRef.current?.();
          }
          return;
        }
        throw new Error(msg);
      }

      const started = (await startResp.json()) as CodexLiveStartResponse;
      if (!mountedRef.current || connectGenRef.current !== myGen) {
        await fetchFn("/api/voice/codex-live/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: started.sessionId }),
        }).catch(() => {});
        await cleanupResources(false);
        return;
      }

      sessionIdRef.current = started.sessionId;
      await peer.setRemoteDescription({ type: "answer", sdp: started.sdp });

      // Attach SSE stream for live transcripts, tool calls, and server-side teardown notifications.
      const sseUrl = `/api/voice/codex-live/events?sessionId=${encodeURIComponent(started.sessionId)}`;
      const es = depsRef.current?.createEventSource
        ? depsRef.current.createEventSource(sseUrl)
        : new EventSource(sseUrl);
      eventSourceRef.current = es;

      es.addEventListener("error", () => {
        if (connectGenRef.current !== myGen) return;
        reportTelemetry(sessionIdRef.current, "sse_error", { state: String(es.readyState ?? "unknown") });
      });

      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const onVisibilityChange = () => {
          if (connectGenRef.current !== myGen || !sessionIdRef.current) return;
          reportTelemetry(
            sessionIdRef.current,
            document.visibilityState === "hidden" ? "visibility_hidden" : "visibility_visible",
            { state: document.visibilityState }
          );
        };
        document.addEventListener("visibilitychange", onVisibilityChange);
        telemetryCleanupsRef.current.push(() => {
          document.removeEventListener("visibilitychange", onVisibilityChange);
        });
      }

      es.addEventListener("message", (ev: MessageEvent) => {
        if (!mountedRef.current || connectGenRef.current !== myGen) return;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(String(ev.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = payload.type;
        if (type === "transcript") {
          const role = payload.role;
          const text = typeof payload.text === "string" ? payload.text : "";
          const isFinal = Boolean(payload.isFinal);
          if (role === "user") {
            setUserTranscript((prev) => (isFinal ? text : prev + text));
          } else if (role === "assistant") {
            setAssistantTranscript((prev) => (isFinal ? text : prev + text));
          }
        } else if (type === "tool_call" && typeof payload.name === "string") {
          setLastToolCall({
            name: payload.name,
            args: (payload.args && typeof payload.args === "object" ? payload.args : {}) as Record<string, unknown>,
          });
          setPhaseSafe("thinking");
        } else if (type === "state" && (payload.state === "listening" || payload.state === "thinking" || payload.state === "speaking")) {
          setPhaseSafe(payload.state);
        } else if (type === "error" && typeof payload.message === "string") {
          setErrorMessage(payload.message);
        } else if (type === "closed") {
          const reason = typeof payload.reason === "string" ? payload.reason : null;
          void cleanupResources(false).then(() => {
            if (!mountedRef.current || connectGenRef.current !== myGen) return;
            if (reason && reason !== "session_not_found") {
              setStatusSafe("error");
              setErrorMessage(reason);
            } else {
              setStatusSafe("disconnected");
            }
          });
        }
      });

      // Lightweight local mic RMS meter for visual feedback.
      if (typeof AudioContext !== "undefined") {
        try {
          const ctx = new AudioContext();
          audioCtxRef.current = ctx;
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          ctx.createMediaStreamSource(micStream).connect(analyser);
          const samples = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
          meterTimerRef.current = setInterval(() => {
            if (!mountedRef.current || mutedRef.current) return;
            setUserAudioLevel(computeMeterLevel(analyser, samples));
          }, METER_INTERVAL_MS);
        } catch {
          // Non-fatal if AudioContext unavailable
        }
      }

      if (mountedRef.current && connectGenRef.current === myGen) {
        setRoomName(started.sessionId);
        setMuted(false);
        setStatusSafe("connected");
        setPhaseSafe("listening");
      }
    } catch (error) {
      reportTelemetry(sessionIdRef.current, "start_failed", { detail: classifyError(error) });
      await cleanupResources(true);
      if (mountedRef.current && connectGenRef.current === myGen) {
        setStatusSafe("error");
        setErrorMessage(classifyError(error));
      }
    }
  }, [cleanupResources, handleDataChannelMessage, reportTelemetry, setPhaseSafe, setStatusSafe]);

  // Sync active pane changes to the backend while connected.
  useEffect(() => {
    const nextPane = options.paneId ?? null;
    if (paneIdRef.current === nextPane) return;
    paneIdRef.current = nextPane;
    const activeSession = sessionIdRef.current;
    if (statusRef.current !== "connected" || !activeSession) return;
    const fetchFn = depsRef.current?.fetch ?? apiFetch;
    void fetchFn("/api/voice/codex-live/pane", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: activeSession, paneId: nextPane }),
    }).catch(() => {});
  }, [options.paneId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectGenRef.current += 1;
      void cleanupResources(true);
    };
  }, [cleanupResources]);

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
    sendBargeIn: triggerBargeIn,
    triggerBargeIn,
  };
}
