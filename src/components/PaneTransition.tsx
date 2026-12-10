import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { useMediaQuery } from "../lib/useMediaQuery.ts";

interface PaneTransitionProps extends ComponentProps<"div"> {
  transitionKey: string;
}

/** 2026-11-12: animate the stable slot, so workspace, machine, pane and lens changes
 * share one transition without remounting terminals or losing their pending input. */
export function PaneTransition({ transitionKey, ...props }: PaneTransitionProps) {
  const element = useRef<HTMLDivElement>(null);
  const previous = useRef(transitionKey);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  useLayoutEffect(() => {
    const changed = previous.current !== transitionKey;
    previous.current = transitionKey;
    if (!changed || reducedMotion || !element.current || document.documentElement.hasAttribute("data-pane-dissolve")) return;
    const tokens = getComputedStyle(element.current);
    // TransitionPanel's enter/center model. A short horizontal glide keeps the
    // incoming window readable; cleanup cancels it on rapid navigation or unmount.
    const animation = element.current.animate([
      { opacity: 0.25, transform: "translateX(10px)" },
      { opacity: 1, transform: "translateX(0)" },
    ], { duration: parseFloat(tokens.getPropertyValue("--dur-sheet-out")) || 240,
      easing: tokens.getPropertyValue("--ease-out").trim() || "ease-out" });
    return () => animation.cancel();
  }, [transitionKey, reducedMotion]);
  return <div {...props} ref={element} />;
}
