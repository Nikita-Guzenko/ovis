import { describe, expect, it } from "bun:test";
import {
  REVEAL_BASE_CPS,
  REVEAL_RAMP_THRESHOLD,
  advanceReveal,
  createRevealScope,
  resolveRevealStart,
  revealRateCps,
} from "./streamingReveal.ts";

describe("streamingReveal", () => {
  it("runs at base cadence for small chunks and speeds up adaptively for large bursts", () => {
    expect(revealRateCps(0)).toBe(0);
    expect(revealRateCps(12)).toBe(REVEAL_BASE_CPS);
    expect(revealRateCps(REVEAL_RAMP_THRESHOLD)).toBe(REVEAL_BASE_CPS);
    expect(revealRateCps(300)).toBeGreaterThan(REVEAL_BASE_CPS * 3);
    expect(revealRateCps(1200)).toBeGreaterThan(revealRateCps(300));
  });

  it("accumulates sub-character carry on fast frames and clamps huge tab-switch deltas", () => {
    const sample = "Hello streaming DeepSeek world!";
    // 4ms at 190 cps = 0.76 chars -> holds carry until next frame
    const step1 = advanceReveal(0, sample.length, 4, 0, sample);
    expect(step1.next).toBe(0);
    expect(step1.carry).toBeGreaterThan(0.5);

    const step2 = advanceReveal(step1.next, sample.length, 4, step1.carry, sample);
    expect(step2.next).toBe(1);

    // 5000ms tab-switch gap clamps to 100ms (~19 chars at base rate, not instant jump across 200 chars)
    const longText = "a".repeat(200);
    const clamped = advanceReveal(0, longText.length, 5000, 0, longText);
    expect(clamped.next).toBeGreaterThan(0);
    expect(clamped.next).toBeLessThan(longText.length);
  });

  it("never splits UTF-16 surrogate pairs (emojis)", () => {
    const emojiText = "A🚀B";
    // "A" is index 0, high surrogate of 🚀 is index 1, low surrogate is index 2.
    // Advancing by 2 chars from 0 lands after index 1 (high surrogate), so guard advances to 3.
    const stepped = advanceReveal(0, emojiText.length, 11, 0, emojiText);
    expect(stepped.next).toBe(3);
    expect(emojiText.slice(0, stepped.next)).toBe("A🚀");
  });

  it("never re-animates historical messages on initial load or tab switch", () => {
    const scope = createRevealScope();
    expect(scope.hydrated).toBe(false);

    // Pre-hydration text snaps immediately even if the turn is live
    expect(resolveRevealStart(scope, "turn-0:answer:0", "Already loaded text", true)).toBe(19);
    // Remounting after hydration still resumes from the already-revealed length
    scope.hydrated = true;
    expect(resolveRevealStart(scope, "turn-0:answer:0", "Already loaded text", true)).toBe(19);
    // Appending newly arrived live text glides from the previous length (19)
    expect(resolveRevealStart(scope, "turn-0:answer:0", "Already loaded text + new chunk", true)).toBe(19);
  });

  it("glides from 0 for brand-new live chunks arriving after hydration and snaps when settled or disabled", () => {
    const scope = createRevealScope();
    scope.hydrated = true;

    // Newly arriving live chunk starts at 0
    expect(resolveRevealStart(scope, "turn-1:answer:0", "Fresh streaming answer", true)).toBe(0);
    // Settled turn (or classic mode / reduced motion) snaps immediately to full length
    expect(resolveRevealStart(scope, "turn-1:answer:0", "Fresh streaming answer", false)).toBe(22);
    // Non-prefix edit/replacement snaps immediately instead of replaying
    expect(resolveRevealStart(scope, "turn-1:answer:0", "Completely replaced reply", true)).toBe(25);
  });
});
