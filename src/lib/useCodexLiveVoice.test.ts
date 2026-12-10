import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useCodexLiveVoice, type CodexLiveVoiceDeps } from "./useCodexLiveVoice.ts";
import type { UseLiveKitVoiceResult } from "./useLiveKitVoice.ts";

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();

  addEventListener(type: string, fn: (...args: any[]) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, event?: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event ?? {});
    }
  }
}

class FakeTrack extends FakeEventTarget {
  enabled = true;
  readyState = "live";
  label = "Fake Earbuds Mic";
  stopped = false;
  stop(): void {
    this.stopped = true;
    this.readyState = "ended";
  }
}

class FakePeerConnection extends FakeEventTarget {
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  channel = new FakeEventTarget();

  addTrack(): void {}
  createDataChannel(): RTCDataChannel {
    return Object.assign(this.channel, { close() {} }) as unknown as RTCDataChannel;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" };
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = { type: String(desc.type ?? "offer"), sdp: String(desc.sdp ?? "") };
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { type: String(desc.type ?? "answer"), sdp: String(desc.sdp ?? "") };
  }
  close(): void {
    this.connectionState = "closed";
  }
}

class FakeEventSource extends FakeEventTarget {
  readyState = 1;
  closed = false;
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

describe("useCodexLiveVoice client telemetry (NIK-861)", () => {
  it("posts WebRTC, ICE, mic_ended, sse_error, and user_hangup telemetry events to /api/voice/codex-live/telemetry", async () => {
    const telemetryPosts: Array<Record<string, unknown>> = [];
    const track = new FakeTrack();
    const peer = new FakePeerConnection();
    const eventSource = new FakeEventSource();

    const deps: CodexLiveVoiceDeps = {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith("/api/voice/codex-live/start")) {
          return new Response(
            JSON.stringify({
              sessionId: "codex-live-test1234",
              sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n",
              voice: "arbor",
              model: "gpt-6-luna",
              planType: "prolite",
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (url.endsWith("/api/voice/codex-live/telemetry")) {
          telemetryPosts.push(body);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      getUserMedia: async () =>
        ({
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }) as unknown as MediaStream,
      createPeerConnection: () => peer as unknown as RTCPeerConnection,
      createEventSource: () => eventSource as unknown as EventSource,
      createAudioElement: () =>
        ({
          autoplay: false,
          style: {},
          setAttribute() {},
          play: async () => {},
          pause() {},
          remove() {},
        }) as unknown as HTMLAudioElement,
    };

    let hook!: UseLiveKitVoiceResult;
    function Harness() {
      hook = useCodexLiveVoice({ deps });
      return null;
    }

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(Harness));
    });

    await act(async () => {
      await hook.startCall();
    });
    expect(hook.status).toBe("connected");

    await act(async () => {
      peer.iceConnectionState = "disconnected";
      peer.emit("iceconnectionstatechange");
      track.readyState = "ended";
      track.emit("ended");
      eventSource.emit("error");
      peer.connectionState = "disconnected";
      peer.emit("connectionstatechange");
    });

    await act(async () => {
      await hook.endCall();
    });

    await act(async () => {
      renderer.unmount();
    });

    const kinds = telemetryPosts.map((p) => p.kind);
    expect(kinds).toContain("ice_state");
    expect(kinds).toContain("mic_ended");
    expect(kinds).toContain("sse_error");
    expect(kinds).toContain("webrtc_state");
    expect(kinds).toContain("user_hangup");
    expect(telemetryPosts.every((p) => p.sessionId === "codex-live-test1234")).toBe(true);
  });
});
