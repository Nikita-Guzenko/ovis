import { describe, expect, it } from "bun:test";
import { completedReply } from "./panePresentation.ts";
import { ReadAloudTracker, speechChunks, speechText, type ReadAloudFrame } from "./readAloud.ts";

const frame = (change: Partial<ReadAloudFrame> = {}): ReadAloudFrame => ({ scope: "pc:pane:epoch:history", active: true, finishId: 1,
  reply: { identity: "old", text: "Old answer" }, ...change });
const newReply = { identity: "new", text: "**Finished** [result](https://example.com)." };

describe("read-aloud completion gate", () => {
  it("baselines old history and speaks one newly proved final reply exactly once", () => {
    const tracker = new ReadAloudTracker();
    expect(tracker.observe(frame(), true)).toBeNull();
    expect(tracker.observe(frame({ finishId: 2, reply: null }), true)).toBeNull();
    expect(tracker.observe(frame({ finishId: 2, reply: newReply }), true)).toBe("Finished result.");
    expect(tracker.observe(frame({ finishId: 2, reply: newReply }), true)).toBeNull();
    expect(tracker.observe(frame({ finishId: 2, reply: { ...newReply, text: "decorated" } }), true)).toBeNull();
  });
  it("never reads old replies on enable, history switch, reconnect or return from an inactive pane", () => {
    const tracker = new ReadAloudTracker();
    tracker.observe(frame(), false);
    expect(tracker.observe(frame(), true)).toBeNull();
    expect(tracker.observe(frame({ scope: "other", finishId: 20, reply: newReply }), true)).toBeNull();
    tracker.observe(frame({ active: false }), true);
    expect(tracker.observe(frame({ finishId: 21, reply: newReply }), true)).toBeNull();
    expect(tracker.observe(frame({ scope: "new epoch", finishId: 1, reply: newReply }), true)).toBeNull();
  });
  it("does not mistake a later finish event with the old answer for a new reply", () => {
    const tracker = new ReadAloudTracker();
    tracker.observe(frame(), true);
    expect(tracker.observe(frame({ finishId: 2 }), true)).toBeNull();
    expect(tracker.observe(frame({ finishId: 2, reply: newReply }), true)).toBe("Finished result.");
  });
  it("extracts only native final prose and ignores streaming work and later user prompts", () => {
    const turn = { role: "assistant" as const, ts: "2026-11-05T18:00:00Z", parts: [
      { kind: "thinking" as const, text: "Private reasoning" },
      { kind: "text" as const, phase: "commentary" as const, text: "Working" },
      { kind: "text" as const, phase: "final_answer" as const, text: "Finished result" },
    ] };
    expect(completedReply({ source: "codex-transcript", turns: [turn] })?.text).toBe("Finished result");
    expect(completedReply({ source: "codex-transcript", turns: [{ ...turn, parts: turn.parts.slice(0, 2) }] })).toBeNull();
    expect(completedReply({ source: "codex-transcript", turns: [turn, { role: "user", ts: null, parts: [{ kind: "text", text: "Next" }] }] })).toBeNull();
  });
  it("removes fenced commands and URL punctuation while keeping prose and inline code", () => {
    expect(speechText("## Ready\n- Run `test`.\n```sh\nrm dangerous\n```\n[Result](https://example.com) ![photo](https://example.com/p.png)"))
      .toBe("Ready Run test. Result");
  });
});

describe("local speech chunks", () => {
  it("bounds text without spaces without one-character requests", () => {
    const text = "x".repeat(4000);
    const chunks = speechChunks(text);
    expect(chunks[0]!.length).toBeLessThanOrEqual(240);
    expect(chunks.slice(1).every(chunk => chunk.length >= 300 && chunk.length <= 480)).toBe(true);
    expect(chunks.join("")).toBe(text);
  });
  it("avoids a tiny trailing request at a hard character boundary", () => {
    for (const length of [241, 721]) {
      const text = "x".repeat(length);
      const chunks = speechChunks(text);
      expect(chunks.every(chunk => chunk.length >= 80 && chunk.length <= 480)).toBe(true);
      expect(chunks.join("")).toBe(text);
    }
  });
  it("keeps all prose in bounded requests", () => {
    const text = "A complete sentence. ".repeat(500).trim();
    const chunks = speechChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.length <= 480)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
    expect(chunks[0]!.length).toBeGreaterThanOrEqual(150);
    expect(chunks[0]!.length).toBeLessThanOrEqual(240);
    expect(chunks.every(chunk => chunk.endsWith("."))).toBe(true);
  });
});
