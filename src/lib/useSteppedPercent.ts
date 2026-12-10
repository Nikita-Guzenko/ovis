import { useEffect, useRef, useState } from "react";

const integerPercent = (value: number): number => Number.isFinite(value) ? Math.round(Math.max(0, Math.min(100, value))) : 0;

/**
 * One displayed percent drives both the number and bar (NIK-716, 19 Nov 2026). Timer ticks,
 * rather than frame interpolation, preserve every integer step even for a 100-point change;
 * their full run takes at most 850 ms. A new target starts from the currently displayed value.
 */
export function useSteppedPercent(percent: number): number {
  const target = integerPercent(percent);
  const [displayed, setDisplayed] = useState(target);
  const current = useRef(target);
  const [reduced, setReduced] = useState(() => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const change = (): void => setReduced(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);

  useEffect(() => {
    const distance = Math.abs(target - current.current);
    if (reduced) {
      current.current = target;
      setDisplayed(target);
      return;
    }
    if (distance === 0) return;
    const direction = target > current.current ? 1 : -1;
    const timer = window.setInterval(() => {
      current.current += direction;
      setDisplayed(current.current);
      if (current.current === target) window.clearInterval(timer);
    }, Math.min(20, 850 / distance));
    return () => window.clearInterval(timer);
  }, [target, reduced]);

  return reduced ? target : displayed;
}
