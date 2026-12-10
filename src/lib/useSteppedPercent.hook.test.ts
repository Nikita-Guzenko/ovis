import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useSteppedPercent } from "./useSteppedPercent.ts";

describe("the drawer's shared displayed percentage", () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const timers = new Map<number, { run: () => void; delay: number }>();
  const listeners = new Set<() => void>();
  let renderer: ReactTestRenderer | null;
  let reduced: boolean;
  let displayed: number;
  let nextTimer: number;
  let elapsed: number;

  function Probe({ percent }: { percent: number }) {
    displayed = useSteppedPercent(percent);
    return createElement("span", { "data-percent": displayed }, `${displayed}%`);
  }
  const mount = (percent: number): void => { act(() => { renderer = create(createElement(Probe, { percent })); }); };
  const target = (percent: number): void => { act(() => { renderer!.update(createElement(Probe, { percent })); }); };
  const tick = (): void => {
    const timer = timers.values().next().value;
    if (!timer) throw new Error("Expected an active percentage timer");
    elapsed += timer.delay;
    act(() => timer.run());
  };

  beforeEach(() => {
    renderer = null; reduced = false; displayed = 0; nextTimer = 0; elapsed = 0;
    timers.clear(); listeners.clear();
    for (const name of ["window", "IS_REACT_ACT_ENVIRONMENT"]) descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      matchMedia: () => ({
        get matches() { return reduced; },
        addEventListener: (_name: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_name: string, listener: () => void) => listeners.delete(listener),
      }),
      setInterval: (run: () => void, delay: number) => { const id = ++nextTimer; timers.set(id, { run, delay }); return id; },
      clearInterval: (id: number) => timers.delete(id),
    } });
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    expect(timers.size).toBe(0);
    expect(listeners.size).toBe(0);
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  it("renders every integer in a full-range change in under one second", () => {
    mount(0); target(100);
    for (let expected = 1; expected <= 100; expected++) { tick(); expect(displayed).toBe(expected); }
    expect(elapsed).toBeLessThan(1000);
    expect(timers.size).toBe(0);
  });

  it("retargets from the displayed value and counts downward without stale ticks", () => {
    mount(25); target(37);
    tick(); tick(); tick(); expect(displayed).toBe(28);
    target(20); expect(timers.size).toBe(1);
    for (let expected = 27; expected >= 20; expected--) { tick(); expect(displayed).toBe(expected); }
    target(80); expect(timers.size).toBe(1);
  });

  it("snaps immediately for reduced motion, including a change during animation", () => {
    mount(25); target(37); tick(); expect(displayed).toBe(26);
    reduced = true; act(() => { for (const listener of listeners) listener(); });
    expect(displayed).toBe(37); expect(timers.size).toBe(0);
    target(100); expect(displayed).toBe(100); expect(timers.size).toBe(0);
    reduced = false; act(() => { for (const listener of listeners) listener(); });
    target(99); tick(); expect(displayed).toBe(99);
  });
});
