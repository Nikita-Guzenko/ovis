/** Local Kokoro Lewis playback. Reply text stays on the Ovis server. */
import { useEffect, useRef, useSyncExternalStore } from "react";

export interface SpokenReply { identity: string; text: string }
export interface ReadAloudFrame {
  scope: string;
  playbackScope?: string;
  active: boolean;
  finishId: number | undefined;
  reply: SpokenReply | null;
}

/** 5 Nov 2026: baseline every enable, selection and reconnect; a native finish must advance it. */
export class ReadAloudTracker {
  private scope: string | null = null;
  private baseline = 0;
  private identity: string | undefined;
  observe(frame: ReadAloudFrame, enabled: boolean): string | null {
    if (!enabled || !frame.active || frame.finishId === undefined) {
      this.scope = null;
      return null;
    }
    if (this.scope !== frame.scope) {
      this.scope = frame.scope;
      this.baseline = frame.finishId;
      this.identity = frame.reply?.identity;
      return null;
    }
    if (frame.finishId <= this.baseline || !frame.reply || frame.reply.identity === this.identity) return null;
    this.baseline = frame.finishId;
    this.identity = frame.reply.identity;
    return speechText(frame.reply.text) || null;
  }
}

/** Read prose and inline code; code fences, image URLs and Markdown punctuation stay silent. */
export function speechText(text: string): string {
  return text.replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, " ")
    .replace(/~~~[^\n]*\n[\s\S]*?(?:~~~|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+[.)][ \t]+)/gm, "")
    .replace(/[*_`~]/g, "").replace(/\s+/g, " ").trim();
}

export interface ReadAloudState {
  enabled: boolean;
  failed: boolean;
  owner: string | null;
  status: "idle" | "loading" | "ready" | "playing" | "paused" | "error";
  blocked: boolean;
}
let state: ReadAloudState = { enabled: false, failed: false, owner: null, status: "idle", blocked: false };
const listeners = new Set<() => void>();
let audio: HTMLAudioElement | null = null;
let objectUrl: string | null = null;
let controller: AbortController | null = null;
let generation = 0;
let ownerScope: string | null = null;
let remaining: string[] = [];
let prepared: Promise<Blob | null> | null = null;
let advancing = false;
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = (): ReadAloudState => state;
export function readAloudSupported(): boolean {
  return typeof document !== "undefined" && typeof document.createElement === "function" && typeof fetch === "function";
}
export function useReadAloudState(): ReadAloudState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
function publish(next: Partial<ReadAloudState>): void { state = { ...state, ...next }; for (const listener of listeners) listener(); }
function player(): HTMLAudioElement {
  if (audio) return audio;
  audio = document.createElement("audio");
  audio.controls = true;
  audio.preload = "auto";
  audio.setAttribute("playsinline", "");
  audio.onplay = () => {
    if (!objectUrl) return;
    publish({ status: "playing", blocked: false });
    prepareNext(generation);
  };
  audio.onpause = () => { if (objectUrl && state.status === "playing") publish({ status: "paused" }); };
  audio.onended = () => {
    if (!objectUrl) return;
    if (remaining.length || prepared) void loadNext(generation);
    else publish({ status: "ready" });
  };
  audio.onerror = () => { if (objectUrl) publish({ status: "error", failed: true }); };
  return audio;
}
/** 15 Nov 2026: keep one media element across clips; Safari grants playback per element. */
export function attachReadAloudAudio(host: HTMLElement): void { host.appendChild(player()); }
export function stopReadAloud(id?: string): void {
  if (id !== undefined && state.owner !== id) return;
  generation++;
  controller?.abort(); controller = null;
  remaining = []; prepared = null; advancing = false; ownerScope = null;
  if (audio) { audio.pause(); audio.removeAttribute("src"); audio.load(); }
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
  publish({ owner: null, status: "idle", failed: false, blocked: false });
}
function stopScope(scope: string): void { if (ownerScope === scope) stopReadAloud(); }
/** 15 Nov 2026: a short first clip starts sooner; later sentence groups amortize generation overhead. */
export function speechChunks(text: string): string[] {
  const result: string[] = [];
  let rest = speechText(text);
  while (rest) {
    const limit = result.length ? 480 : 240;
    const minimum = result.length ? 300 : 150;
    if (rest.length <= limit) { result.push(rest); break; }
    const prefix = rest.slice(0, limit);
    let sentence = 0;
    for (const match of prefix.matchAll(/[.!?](?=\s|$)/g)) {
      const end = match.index + 1;
      if (end >= minimum) sentence = end;
    }
    const space = prefix.lastIndexOf(" ");
    let end = sentence || (space >= minimum ? space : limit);
    // An unbroken token just over the limit still needs two useful clips, not a one-letter request.
    if (!sentence && rest.length - end < 80) {
      const balanced = Math.max(minimum, rest.length - 80);
      const boundary = rest.lastIndexOf(" ", balanced);
      end = boundary >= minimum ? boundary : balanced;
    }
    result.push(rest.slice(0, end)); rest = rest.slice(end).trimStart();
  }
  return result;
}
async function tryPlay(run: number): Promise<void> {
  try { await player().play(); }
  catch { if (run === generation && !state.failed) publish({ status: "ready", blocked: true }); }
}
/** Keep just one next Blob, never another media element or an unbounded object-URL queue. */
function prepareNext(run: number): Promise<Blob | null> | null {
  if (run !== generation || prepared || !remaining.length) return prepared;
  const text = remaining.shift()!;
  const request = new AbortController();
  controller = request;
  prepared = (async () => {
    try {
      const response = await fetch("/api/read-aloud", { method: "POST", headers: { "Content-Type": "application/json" },
        credentials: "same-origin", body: JSON.stringify({ text }), signal: request.signal });
      if (!response.ok || !response.headers.get("content-type")?.includes("audio/wav")) return null;
      const blob = await response.blob();
      return run === generation ? blob : null;
    } catch {
      // A prefetch failure becomes visible only after the current clip finishes.
      return null;
    } finally {
      if (controller === request) controller = null;
    }
  })();
  return prepared;
}
async function loadNext(run: number): Promise<void> {
  if (run !== generation || advancing) return;
  const next = prepareNext(run);
  if (!next) return;
  advancing = true;
  publish({ status: "loading", blocked: false });
  const blob = await next;
  if (run !== generation) return;
  prepared = null; advancing = false;
  if (!blob) { publish({ status: "error", failed: true }); return; }
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(blob);
  const element = player(); element.src = objectUrl; element.load();
  publish({ status: "ready" });
  await tryPlay(run);
}
export function playReply(id: string, scope: string, text: string): void {
  stopReadAloud();
  const chunks = speechChunks(text);
  if (!chunks.length || !readAloudSupported()) return;
  ownerScope = scope; remaining = chunks;
  publish({ owner: id, failed: false });
  // Unlock from the tap, then keep native controls available if iOS rejects the later play.
  const element = player();
  element.src = "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==";
  void element.play().catch(() => undefined);
  void loadNext(generation);
}
export function resumeReadAloud(): void { void tryPlay(generation); }
export function setReadAloudEnabled(enabled: boolean, confirmation = "Read aloud is on."): void {
  stopReadAloud(); publish({ enabled });
  if (enabled) playReply("confirmation", "confirmation", confirmation);
}
export function useReadAloud(frame: ReadAloudFrame): void {
  const { enabled } = useReadAloudState();
  const tracker = useRef(new ReadAloudTracker());
  const scope = frame.playbackScope ?? frame.scope;
  useEffect(() => {
    const text = tracker.current.observe(frame, enabled);
    if (!frame.active) stopScope(scope);
    else if (enabled && text !== null) playReply(frame.scope, scope, text);
  }, [enabled, scope, frame.scope, frame.active, frame.finishId, frame.reply?.identity, frame.reply?.text]);
  useEffect(() => () => { stopScope(scope); }, [frame.scope, scope]);
}
