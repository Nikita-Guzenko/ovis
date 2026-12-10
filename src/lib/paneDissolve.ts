import { flushSync } from "react-dom";
import "../components/PaneDissolve.css";

let pending: Promise<void> = Promise.resolve();
let running: ViewTransition | null = null;

/** 2026-11-12: preserve the outgoing page as a browser snapshot, not a second live
 * terminal. Serialize snapshot updates so quick arrow clicks each advance one pane. */
export function dissolvePane(panel: HTMLElement | null, select: () => void): void {
  pending = pending.then(async () => {
    running?.skipTransition();
    if (running) await running.finished;
    if (!panel?.isConnected || !document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      flushSync(select);
      return;
    }
    const root = document.documentElement;
    root.dataset.paneDissolve = "";
    panel.style.viewTransitionName = "ovis-chat-page";
    const transition = document.startViewTransition(() => { flushSync(select); });
    running = transition;
    const cleanup = (): void => {
      if (running !== transition) return;
      running = null;
      delete root.dataset.paneDissolve;
      panel.style.removeProperty("view-transition-name");
    };
    // A hidden page may skip its animation; its selection callback still runs.
    void transition.ready.catch(() => undefined);
    void transition.finished.then(cleanup, cleanup);
    await transition.updateCallbackDone;
  }).catch((error: unknown) => { console.error("Pane dissolve failed", error); });
}
