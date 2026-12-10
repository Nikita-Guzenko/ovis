import { afterEach, describe, expect, it } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { CallAgentBanner, CallAgentButton, VoiceCallProvider, useCallAgent, type CallAgentBannerProps } from "./CallAgent.tsx";

function textOf(root: ReactTestInstance): string {
  return root
    .findAll((node) => typeof node.children?.[0] === "string")
    .flatMap((node) => node.children.filter((child): child is string => typeof child === "string"))
    .join(" ");
}

function renderBanner(overrides: Partial<CallAgentBannerProps> = {}) {
  const props: CallAgentBannerProps = {
    status: "connected",
    phase: "listening",
    userTranscript: "",
    assistantTranscript: "",
    lastToolCall: null,
    errorMessage: null,
    muted: false,
    userAudioLevel: 0,
    onToggleMute: () => {},
    onInterrupt: () => {},
    onHangUp: () => {},
    ...overrides,
  };
  let renderer: ReactTestRenderer;
  act(() => {
    renderer = create(createElement(CallAgentBanner, props));
  });
  return renderer!;
}

describe("CallAgentButton", () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  it("renders idle and active states with accessible attributes", () => {
    act(() => {
      renderer = create(
        createElement(CallAgentButton, {
          active: false,
          onClick: () => {},
          disabled: false,
        })
      );
    });
    const idleBtn = renderer!.root.findByType("button");
    expect(idleBtn.props["data-active"]).toBeUndefined();
    expect(idleBtn.props["aria-pressed"]).toBe(false);
    expect(idleBtn.props["aria-label"]).toBe("Call agent (live voice)");

    act(() => {
      renderer!.update(
        createElement(CallAgentButton, {
          active: true,
          connecting: true,
          onClick: () => {},
          disabled: false,
        })
      );
    });
    const activeBtn = renderer!.root.findByType("button");
    expect(activeBtn.props["data-active"]).toBe("true");
    expect(activeBtn.props["data-connecting"]).toBe("true");
    expect(activeBtn.props["aria-pressed"]).toBe(true);
    expect(activeBtn.props["aria-label"]).toBe("End voice call");
  });
});

describe("CallAgentBanner", () => {
  let renderer: ReactTestRenderer | null = null;

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
  });

  it("renders connecting state", () => {
    renderer = renderBanner({ status: "connecting", phase: "listening" });
    expect(textOf(renderer.root)).toContain("Connecting voice...");
    const muteBtn = renderer.root.findByProps({ className: "call-agent-mute-button" });
    expect(muteBtn.props.disabled).toBe(true);
  });

  it("renders listening state with live transcript and audio meter", () => {
    renderer = renderBanner({
      status: "connected",
      phase: "listening",
      userTranscript: "Run git status",
      userAudioLevel: 0.25,
    });
    expect(textOf(renderer.root)).toContain("Run git status");
    const meterFill = renderer.root.findByProps({ className: "call-agent-meter-fill" });
    expect(meterFill.props.style.transform).toBe("scaleX(1)");
  });

  it("renders muted state inside listening phase", () => {
    let toggleCalls = 0;
    renderer = renderBanner({
      status: "connected",
      phase: "listening",
      muted: true,
      userAudioLevel: 0.5,
      onToggleMute: () => {
        toggleCalls += 1;
      },
    });
    expect(textOf(renderer.root)).toContain("Microphone muted");
    const muteBtn = renderer.root.findByProps({ className: "call-agent-mute-button" });
    expect(muteBtn.props["data-muted"]).toBe("true");
    expect(muteBtn.props["aria-label"]).toBe("Unmute microphone");
    act(() => {
      muteBtn.props.onClick();
    });
    expect(toggleCalls).toBe(1);
  });

  it("renders thinking state with tool call context and transcript preview", () => {
    renderer = renderBanner({
      status: "connected",
      phase: "thinking",
      userTranscript: "run tests",
      lastToolCall: { name: "sendMessageToSession", args: { message: "bun test" } },
    });
    const text = textOf(renderer.root);
    expect(text).toContain("Running command…");
    expect(text).toContain("run tests");
    const wave = renderer.root.findByProps({ className: "call-agent-wave" });
    expect(wave.props["data-phase"]).toBe("thinking");
  });

  it("renders speaking state with assistant transcript, speaking wave, and interactive Interrupt button", () => {
    let interrupted = 0;
    renderer = renderBanner({
      status: "connected",
      phase: "speaking",
      assistantTranscript: "All 14 tests passed.",
      onInterrupt: () => {
        interrupted += 1;
      },
    });
    expect(textOf(renderer.root)).toContain("All 14 tests passed.");
    const wave = renderer.root.findByProps({ className: "call-agent-wave" });
    expect(wave.props["data-phase"]).toBe("speaking");
    const interruptBtn = renderer.root.findByProps({ className: "call-agent-interrupt-button" });
    act(() => {
      interruptBtn.props.onClick();
    });
    expect(interrupted).toBe(1);
  });

  it("renders error state with errorMessage, Retry, and Dismiss/HangUp", () => {
    let retries = 0;
    let hangups = 0;
    renderer = renderBanner({
      status: "error",
      errorMessage: "Microphone permission denied.",
      onRetry: () => {
        retries += 1;
      },
      onHangUp: () => {
        hangups += 1;
      },
    });
    expect(textOf(renderer.root)).toContain("Microphone permission denied.");
    const retryBtn = renderer.root.findByProps({ className: "call-agent-pill-button" });
    const hangupBtn = renderer.root.findByProps({ className: "call-agent-hangup-button" });
    act(() => {
      retryBtn.props.onClick();
      hangupBtn.props.onClick();
    });
    expect(retries).toBe(1);
    expect(hangups).toBe(1);
  });
});

describe("VoiceCallProvider and useCallAgent", () => {
  it("provides default disconnected call context outside provider", () => {
    let captured: ReturnType<typeof useCallAgent> | null = null;
    function Consumer() {
      captured = useCallAgent();
      return null;
    }
    act(() => {
      create(createElement(Consumer));
    });
    expect(captured).not.toBeNull();
    expect(captured!.callActive).toBe(false);
    expect(captured!.status).toBe("disconnected");
    expect(captured!.activePaneId).toBeNull();
  });

  it("provides activePaneId and persists state across selectedPaneId updates", () => {
    let captured: ReturnType<typeof useCallAgent> | null = null;
    function Consumer() {
      captured = useCallAgent();
      return null;
    }
    let renderer: ReactTestRenderer;
    act(() => {
      renderer = create(
        createElement(
          VoiceCallProvider,
          { selectedPaneId: "pane-1" },
          createElement(Consumer)
        )
      );
    });
    expect(captured!.activePaneId).toBe("pane-1");
    expect(captured!.status).toBe("disconnected");

    // Switch pane without tearing down provider
    act(() => {
      renderer.update(
        createElement(
          VoiceCallProvider,
          { selectedPaneId: "pane-2" },
          createElement(Consumer)
        )
      );
    });
    expect(captured!.activePaneId).toBe("pane-2");
  });
});
