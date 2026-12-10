import type { ConversationPart, ConversationTurn } from "../../shared/protocol.ts";
import { turnSkills } from "./skillActivity.ts";
import { isTodoTool, todoSnapshot, type TodoItem } from "./todos.ts";
import { t } from "./i18n.ts";

export type ToolPart = Extract<ConversationPart, { kind: "tool" }>;
export type ThinkingPart = Extract<ConversationPart, { kind: "thinking" }>;
export type TextPart = Extract<ConversationPart, { kind: "text" }>;

/**
 * A turn the way Codex shows it: everything the agent did on the way — tool calls,
 * reasoning and the narration between them — folded under one "Worked for 7s · 1 edit"
 * header, and only what it said after the last action left out in the open as the answer.
 */
export interface SplitTurn {
  work: ConversationPart[];
  answer: TextPart[];
}

export function splitTurn(parts: ConversationPart[]): SplitTurn {
  let lastAction = -1;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part?.kind !== "text" || part.phase === "commentary") lastAction = index;
  }
  const isProse = (part: ConversationPart): part is TextPart => part.kind === "text" && part.text.trim().length > 0;
  return {
    work: parts.filter((part, index) => part.kind !== "text" || (isProse(part) && part.phase !== "final_answer" && index <= lastAction)),
    answer: parts.filter((part, index): part is TextPart => isProse(part) && (part.phase === "final_answer" || index > lastAction)),
  };
}

/**
 * Text only (NIK-706): what an agent turn said, in its own order, without the tool, command and
 * thinking rows around it. Codex's commentary between tool calls is said too, so it stays; images
 * an agent attached go with the rows. Drawn from the turn itself at each render, so switching it off brings
 * back every row, the ones that arrived while it was on included.
 */
export function textOnlyProse(parts: ConversationPart[]): TextPart[] {
  return parts.filter((part): part is TextPart => part.kind === "text" && part.text.trim().length > 0);
}

/**
 * Whether Text only keeps a turn's row: a user turn, an agent turn that said something, and the
 * compaction and runtime notices; an agent turn of tool calls alone and an OmO "background task
 * ended" card leave no row, so no blank room either.
 */
export function textOnlyKeeps(turn: ConversationTurn, live = false, waiting = false): boolean {
  // a "background task ended" card is recorded as a user turn (seen on a Claude Code pane, 18 Nov 2026)
  if (turn.parts.some((part) => part.kind === "task_result")) return false;
  if (turn.role === "user") return true;
  if (turn.parts.some((part) => part.kind === "compact" || part.kind === "notice")) return true;
  // Keep an empty row only for its visible Working head, never for settled tools (19 Nov 2026).
  return textOnlyProse(turn.parts).length > 0 || (live && !waiting);
}

/**
 * A work block is open while its turn runs and folded once the turn settles: the answer stays
 * outside the fold, so a finished turn reads as its answer under one "Worked for" row.
 *
 * A settled turn keeps its block open when the work holds words the answer does not end on:
 * prose with no answer at all (an action came after the last words, or Codex commentary had no
 * final answer), or prose recorded after the last answer part. Folding would hide the newest
 * thing the agent said, or all of it. It takes the turn's parts, not the split: the order decides.
 */
export function workStartsOpen(live: boolean, parts: ConversationPart[]): boolean {
  if (live) return true;
  const lastAnswer = splitTurn(parts).answer.at(-1);
  const after = lastAnswer === undefined ? 0 : parts.lastIndexOf(lastAnswer) + 1;
  // everything readable after the last answer part is work: it is inside the fold
  return parts.slice(after).some((part) => part.kind === "text" && part.text.trim().length > 0);
}

export type WorkCategory = "edit" | "read" | "command" | "other";

/** "{n} edit" / "{n} edits": both forms are translated, Korean uses one */
export const CATEGORY_LABEL: Record<WorkCategory, [singular: string, plural: string]> = {
  edit: ["{n} edit", "{n} edits"],
  read: ["{n} file read", "{n} file reads"],
  command: ["{n} command", "{n} commands"],
  other: ["{n} other tool", "{n} other tools"],
};

export function toolCategory(name: string): WorkCategory {
  const lower = name.toLowerCase();
  if (/edit|write|patch|create_file|multiedit/.test(lower)) return "edit";
  if (/^(read|glob|grep|ls|list|search|find|cat)/.test(lower)) return "read";
  if (/bash|command|shell|exec|eval|run/.test(lower)) return "command";
  return "other";
}

export type WorkGlyphKind = WorkCategory | "search" | "web" | "todo" | "thinking";

/** Semantic glyph for a single tool row on the phase spine. */
export function toolGlyphKind(name: string): WorkGlyphKind {
  if (isTodoTool(name)) return "todo";
  const lower = name.toLowerCase();
  if (/^(grep|glob|search|find|ls|list)/.test(lower) || /search|find_by_name|grep/.test(lower)) return "search";
  if (/web|fetch|http|curl|browse|url/.test(lower)) return "web";
  return toolCategory(name);
}

/** Ordered unique visual categories present in a work block for its stacked icon summary. */
export function workBlockGlyphs(parts: readonly ConversationPart[]): WorkGlyphKind[] {
  const seen = new Set<WorkGlyphKind>();
  const order: WorkGlyphKind[] = [];
  const add = (kind: WorkGlyphKind) => {
    if (!seen.has(kind)) {
      seen.add(kind);
      order.push(kind);
    }
  };
  for (const part of parts) {
    if (part.kind === "thinking" && part.text.trim().length > 0) add("thinking");
    else if (part.kind === "tool" && !part.skill && !isTodoTool(part.name)) add(toolCategory(part.name));
  }
  return order.slice(0, 4);
}

/**
 * "1 edit · 2 file reads · 1 command" — the block's header, in the order a reader cares about.
 * The failures are not in it (`workFailed`): a narrow header cuts this line short.
 */
export function workSummary(parts: readonly ConversationPart[]): string {
  const counts: Record<WorkCategory, number> = { edit: 0, read: 0, command: 0, other: 0 };
  for (const part of parts) {
    if (part.kind !== "tool") continue;
    // a todo update is the plan, pinned under the chat, not an edit: TodoWrite would match /write/
    if (!part.skill && !isTodoTool(part.name)) counts[toolCategory(part.name)] += 1;
  }
  const skills = turnSkills(parts).length;
  return [...(skills > 0 ? [t(skills === 1 ? "{n} skill" : "{n} skills", { n: skills })] : []), ...(Object.keys(counts) as WorkCategory[])
    .filter((category) => counts[category] > 0)
    .map((category) => t(CATEGORY_LABEL[category][counts[category] === 1 ? 0 : 1], { n: counts[category] }))]
    .join(" · ");
}

/**
 * How many calls failed, whatever they were. The folded header says it apart from the counts, where
 * it is never cut: it is what a glance at a finished turn must not miss, and the fold hides the row.
 */
export function workFailed(parts: readonly ConversationPart[]): number {
  return parts.filter((part) => part.kind === "tool" && part.error === true).length;
}

/** "7s" / "1m 12s" for a block header; null when the span is unknown or nonsense. */
export function formatWorkDuration(startTs: string | null, endTs: string | null): string | null {
  if (startTs === null || endTs === null) return null;
  const ms = Date.parse(endTs) - Date.parse(startTs);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return t("{s}s", { s: seconds });
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest > 0 ? t("{m}m {s}s", { m: minutes, s: rest }) : t("{m}m", { m: minutes });
  return t("{h}h {m}m", { h: Math.floor(minutes / 60), m: minutes % 60 });
}

/**
 * end_ts is the latest activity time, not proof that an approval-blocked turn finished.
 *
 * `sentOver` is the assistant turn that was last when a message was sent. The pushed status turns
 * `working` before the transcript holds the new user message, so until it does, that finished turn
 * is still the last one and must not be titled as if it were the one running. The turn itself, not
 * its time: a turn may have no `ts`, and the browser's clock and the transcript's need not agree.
 */
export function isLiveWorkTurn(turn: ConversationTurn, last: boolean, status?: string, sentOver?: ConversationTurn | null): boolean {
  if (turn === sentOver) return false;
  return last && turn.role === "assistant" && (status === "working" || status === "blocked");
}

/**
 * One todo call in a run of them. `state` is the transcript's own word for it (shared/protocol.ts):
 * `unknown` when it records none (Codex after its output, other agents, older servers). Nothing
 * here reads the output text or its emptiness for an outcome.
 */
export interface TodoAttempt {
  part: ToolPart;
  state: "ok" | "pending" | "error" | "unknown";
  /** the list this call left, null when it cannot be read */
  items: TodoItem[] | null;
}

/**
 * Todo calls the agent made one after another, with nothing between them, drawn as one row: the
 * plan's progress without a line per snapshot. Every attempt stays inside it, in order.
 */
export interface TodoGroup {
  /** stable while calls are appended and the page is polled again: the first call's own id, in its turn's row */
  id: string;
  attempts: TodoAttempt[];
  /**
   * The list the row stands for: the latest call that completed (`ok`, or done with no recorded
   * outcome). Null when none did. Its items are null when that list cannot be read; an earlier list
   * never stands in for it.
   */
  current: TodoAttempt | null;
  /** calls that have not answered, and calls that failed (by the transcript's flag) */
  pending: number;
  failed: number;
}

function attemptOf(part: ToolPart): TodoAttempt {
  return { part, state: part.state ?? "unknown", items: todoSnapshot(part) };
}

/**
 * The runs of two or more todo calls in a turn, by their first call. It walks the turn's own parts,
 * before hidden thinking, skills or the answer are taken out: any other part, narration included,
 * ends a run, so nothing the agent did between two updates is folded away. `rowKey` is the turn's
 * row in the timeline; with the first call's original index it names a run whose calls carry no id.
 */
export function todoGroups(parts: readonly ConversationPart[], rowKey: string): Map<ToolPart, TodoGroup> {
  const groups = new Map<ToolPart, TodoGroup>();
  let run: { start: number; parts: ToolPart[] } | null = null;
  const close = () => {
    if (run !== null && run.parts.length > 1) {
      const first = run.parts[0]!;
      const attempts = run.parts.map(attemptOf);
      let current: TodoAttempt | null = null;
      // a call flagged failed never stands for the list, whatever state it carries
      for (const attempt of attempts) if ((attempt.state === "ok" || attempt.state === "unknown") && attempt.part.error !== true) current = attempt;
      groups.set(first, {
        id: JSON.stringify([rowKey, first.call_id ?? `#${run.start}`]),
        attempts,
        current,
        pending: attempts.filter((attempt) => attempt.state === "pending").length,
        failed: attempts.filter((attempt) => attempt.state === "error" || attempt.part.error === true).length,
      });
    }
    run = null;
  };
  parts.forEach((part, index) => {
    if (part.kind === "tool" && !part.skill && isTodoTool(part.name)) {
      if (run === null) run = { start: index, parts: [] };
      run.parts.push(part);
    } else close();
  });
  close();
  return groups;
}

/** The rows a work block draws: skills are chips beside the prompt, thinking only when shown. */
export function visibleWorkParts(parts: ConversationPart[], showThinking: boolean): ConversationPart[] {
  return parts.filter((part) => part.kind !== "skill" && (showThinking || part.kind !== "thinking"));
}

/**
 * Whether the open work block's head says the agent waits for the user ("Needs you") instead of
 * "Working…". By the pane's status, not by a parsed prompt: a blocked pane whose menu no reader
 * knows waits just the same, and a question in Codex's queue leaves Codex working.
 */
export function isWaitingWorkTurn(live: boolean, status?: string): boolean {
  return live && status === "blocked";
}
