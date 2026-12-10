import { createContext, useContext, useEffect, useRef, useState } from "react";

/** Base smooth reveal cadence in characters per second (150-240 cps target). */
export const REVEAL_BASE_CPS = 190;
/** Backlog above this many characters ramps reveal speed adaptively so large bursts never lag. */
export const REVEAL_RAMP_THRESHOLD = 48;
/** Additional chars/sec per buffered character above REVEAL_RAMP_THRESHOLD. */
export const REVEAL_ADAPTIVE_SLOPE = 2.6;
/** Clamp per-frame delta so backgrounded tabs do not cause multi-second jumps. */
export const REVEAL_MAX_DT_MS = 100;

export interface RevealEntry {
  text: string;
  revealed: number;
}

export interface StreamingRevealScope {
  /** Becomes true after the pane's initial loaded snapshot commits; turns seen before then never animate. */
  hydrated: boolean;
  /** Highest revealed prefix per part key so virtualized remounts never replay text. */
  seen: Map<string, RevealEntry>;
}

export function createRevealScope(): StreamingRevealScope {
  return { hydrated: false, seen: new Map() };
}

export const StreamingRevealContext = createContext<StreamingRevealScope | null>(null);

/** Effective characters-per-second for the current unrevealed backlog. */
export function revealRateCps(remaining: number): number {
  if (remaining <= 0) return 0;
  if (remaining <= REVEAL_RAMP_THRESHOLD) return REVEAL_BASE_CPS;
  return REVEAL_BASE_CPS + (remaining - REVEAL_RAMP_THRESHOLD) * REVEAL_ADAPTIVE_SLOPE;
}

/** Advance a reveal cursor by one frame without splitting UTF-16 surrogate pairs. */
export function advanceReveal(
  current: number,
  target: number,
  dtMs: number,
  carry: number,
  text: string,
): { next: number; carry: number } {
  if (current >= target) return { next: target, carry: 0 };
  const clampedDt = Math.min(Math.max(dtMs, 0), REVEAL_MAX_DT_MS);
  const cps = revealRateCps(target - current);
  const raw = carry + (clampedDt / 1000) * cps;
  const whole = Math.floor(raw);
  if (whole <= 0) return { next: current, carry: raw };
  let next = Math.min(target, current + whole);
  if (next > 0 && next < target) {
    const code = text.charCodeAt(next - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      next = Math.min(target, next + 1);
    }
  }
  return { next, carry: next >= target ? 0 : raw - whole };
}

/**
 * Determine the starting reveal length for a part on mount or text update without replaying
 * historical content. Mutates `scope.seen` only when baseline-snapping unseen pre-hydration text
 * or non-prefix replacements so subsequent remounts stay consistent.
 */
export function resolveRevealStart(
  scope: StreamingRevealScope | null,
  partKey: string,
  text: string,
  shouldAnimate: boolean,
): number {
  if (!shouldAnimate || scope === null) {
    if (scope !== null) scope.seen.set(partKey, { text, revealed: text.length });
    return text.length;
  }
  const existing = scope.seen.get(partKey);
  if (existing !== undefined) {
    if (text === existing.text) return Math.min(existing.revealed, text.length);
    if (text.startsWith(existing.text)) {
      return Math.min(existing.revealed, text.length);
    }
    // Non-prefix edit or rewind: snap cleanly instead of replaying from zero.
    scope.seen.set(partKey, { text, revealed: text.length });
    return text.length;
  }
  if (!scope.hydrated) {
    // Already present when this pane/tab loaded: never animate historical text.
    scope.seen.set(partKey, { text, revealed: text.length });
    return text.length;
  }
  // Newly arriving live chunk after hydration: start at 0 and glide in smoothly.
  scope.seen.set(partKey, { text, revealed: 0 });
  return 0;
}

/**
 * Smoothly reveals newly arriving assistant text chunks via requestAnimationFrame when enabled
 * (DSH mode, live turn, non-reduced motion). Snaps immediately when settled, disabled, or replaced,
 * and never re-animates historical messages on initial load, tab switch, or virtualized remount.
 */
export function useStreamingReveal(partKey: string, text: string, live: boolean, enabled: boolean): string {
  const scope = useContext(StreamingRevealContext);
  const shouldAnimate = enabled && live && scope !== null;

  const [state, setState] = useState<{ scope: StreamingRevealScope | null; key: string; count: number }>(() => ({
    scope,
    key: partKey,
    count: resolveRevealStart(scope, partKey, text, shouldAnimate),
  }));

  const targetRef = useRef(text);
  targetRef.current = text;
  const carryRef = useRef(0);
  const rafRef = useRef(0);
  const revealedRef = useRef(state.count);

  // Derive synchronous display length so snaps (!live, !enabled, scope/key swap, replacement) happen with zero flicker.
  let currentCount: number;
  if (!shouldAnimate) {
    currentCount = text.length;
  } else if (state.scope !== scope || state.key !== partKey) {
    currentCount = resolveRevealStart(scope, partKey, text, true);
  } else {
    const existing = scope.seen.get(partKey);
    if (existing !== undefined && !text.startsWith(existing.text) && !existing.text.startsWith(text)) {
      currentCount = text.length;
    } else {
      currentCount = Math.min(Math.max(state.count, existing?.revealed ?? 0), text.length);
    }
  }

  // Cancel any in-flight rAF when scope, key, or enabled/live status changes, or on unmount.
  useEffect(() => () => {
    if (rafRef.current !== 0) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, [scope, partKey, shouldAnimate]);

  useEffect(() => {
    if (scope === null) return;
    if (!shouldAnimate) {
      if (rafRef.current !== 0) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      carryRef.current = 0;
      revealedRef.current = text.length;
      scope.seen.set(partKey, { text, revealed: text.length });
      setState((prev) => (prev.scope === scope && prev.key === partKey && prev.count === text.length ? prev : { scope, key: partKey, count: text.length }));
      return;
    }

    const existing = scope.seen.get(partKey);
    const keyChanged = state.scope !== scope || state.key !== partKey;
    const isAppend = !keyChanged && existing !== undefined && text.startsWith(existing.text);

    // If a rAF loop is already gliding on a monotonic append, let it continue smoothly without resetting timing.
    if (isAppend && rafRef.current !== 0) {
      scope.seen.set(partKey, { text, revealed: revealedRef.current });
      return;
    }

    const startCount = keyChanged || existing === undefined
      ? resolveRevealStart(scope, partKey, text, true)
      : isAppend
        ? Math.min(Math.max(existing.revealed, revealedRef.current), text.length)
        : text.length;

    revealedRef.current = startCount;

    if (startCount >= text.length) {
      if (rafRef.current !== 0) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      carryRef.current = 0;
      scope.seen.set(partKey, { text, revealed: text.length });
      setState((prev) => (prev.scope === scope && prev.key === partKey && prev.count === text.length ? prev : { scope, key: partKey, count: text.length }));
      return;
    }

    scope.seen.set(partKey, { text, revealed: startCount });
    setState((prev) => (prev.scope === scope && prev.key === partKey && prev.count === startCount ? prev : { scope, key: partKey, count: startCount }));

    let lastTime = performance.now();
    const tick = (now: number): void => {
      const targetText = targetRef.current;
      const dt = now - lastTime;
      lastTime = now;
      const stepped = advanceReveal(revealedRef.current, targetText.length, dt, carryRef.current, targetText);
      carryRef.current = stepped.carry;
      if (stepped.next !== revealedRef.current) {
        revealedRef.current = stepped.next;
        scope.seen.set(partKey, { text: targetText, revealed: revealedRef.current });
        setState({ scope, key: partKey, count: revealedRef.current });
      }
      if (revealedRef.current < targetText.length) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
        carryRef.current = 0;
      }
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, [scope, partKey, text, shouldAnimate]);

  return currentCount >= text.length ? text : text.slice(0, currentCount);
}
