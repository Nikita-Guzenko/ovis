import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentStatus, ConversationTurn, InteractivePrompt, PaneInfo, SessionSnapshot, TabInfo, WorkspaceInfo } from "../shared/protocol.ts";
import { paneConversation, type RecognizedConversation } from "./conversation.ts";
import { agentStart, HerdrError, paneRead, paneSendKeys, paneSendText, sessionSnapshot, tabClose, tabCreate } from "./herdr/client.ts";
import { handlePromptRequest, noteSubmitted, readPrompt, type PromptRequestOptions } from "./prompt.ts";
import { loadVoiceCredentials } from "./voice-bridge.ts";
import type { VoiceBrainToolCall, VoiceToolContext } from "./voice-pipeline.ts";

const MAX_SUMMARY_CHARS = 340;
const MAX_COMPLETION_MESSAGE_CHARS = 400;
const TRUNCATION_MARKER = " [truncated — call getPaneContext for full output]";
const MAX_PROMPT_DETAIL_CHARS = 260;
const DEFAULT_SUBMIT_DELAY_MS = 120;
const DEFAULT_SEND_DEDUPE_WINDOW_MS = 5_000;
const DEFAULT_SPAWN_READY_TIMEOUT_MS = 12_000;
const DEFAULT_SPAWN_READY_POLL_MS = 250;
const MAX_RECENT_UPDATES = 12;
const RECENT_UPDATE_RETENTION_MS = 15 * 60_000;
const PROTECTED_AUTO_REUSE_TAB_RE = /^(?:fixer|rich|ovis(?:\s+voice)?|voice(?:\s+agent)?)$/i;
const STARTUP_BLOCKER_RE = /\b(?:do you trust|trust (?:this|the) (?:folder|contents|workspace|project)|sign in|log in|enter to confirm|press enter to trust)\b/i;
// Match idle agent input prompts only (NOT busy indicators like "esc to cancel", shell prompts, or menu rows like "❯ 1.").
const STARTUP_READY_PROMPT_RE = /(?:^|\n)\s*(?:[›❯]\s*(?:$|type a message|ask anything|send a message)|>\s*(?:type a message|ask anything|send a message)|ctrl\+c to exit)/im;
const POSITIVE_OPTION_RE = /\b(?:allow|yes|approve|accept|confirm|permit|grant|continue|proceed|trust|ok)\b/i;
const NEGATIVE_OPTION_RE = /\b(?:deny|no|reject|decline|cancel|abort|refuse|block|stop|dismiss|skip)\b/i;
const NEGATIVE_PREFIX_RE = /^(?:no|deny|reject|decline|cancel|abort|refuse|block|stop|don't|do not|never)\b|\b(?:don't allow|do not allow|never allow)\b/i;

export interface ProactiveUpdateMeta {
  paneId?: string;
  tabName?: string;
  agent?: string;
  kind?: "completion" | "prompt" | "update";
  truncated?: boolean;
}

export interface RecentVoiceUpdate {
  id: string;
  at: string;
  paneId: string;
  tabName: string;
  agent?: string;
  kind: "completion" | "prompt" | "update";
  summary: string;
  truncated: boolean;
}

export interface VoiceContextBroadcaster {
  broadcastContextualUpdate(summary: string, paneId?: string, meta?: ProactiveUpdateMeta): Promise<void>;
}

export interface VoiceToolResult {
  ok: boolean;
  status?: "sent" | "done" | "started_not_ready" | "needs_approval";
  delivered?: boolean;
  deduplicated?: boolean;
  paneId?: string;
  title?: string;
  tabName?: string;
  resolvedFrom?: "explicit" | "active_pane" | "last_interacted" | "focused_fallback";
  requestId?: string;
  optionIndex?: number;
  optionLabel?: string;
  nextPrompt?: { id: string; question: string; options: string[] };
  agentStatus?: string;
  error?: string;
  message?: string;
}

export interface SendMessageToSessionArgs {
  message?: string;
  paneId?: string;
  clearFirst?: boolean;
}

export interface SpawnProjectSessionArgs {
  project?: string;
  agent?: string;
  task?: string;
  tabName?: string;
  forceNew?: boolean;
}

export interface ManagePaneArgs {
  action?: "stop" | "restart" | "close" | string;
  paneId?: string;
  agent?: string;
}

export interface ManageTasksArgs {
  action?: "create_clickup" | "list_waiting" | "comment_linear" | string;
  title?: string;
  description?: string;
  project?: string;
  issueKey?: string;
}

const HOME_DIR = homedir();

export const CLICKUP_PERSONAL_TASKS_LIST_ID = process.env.OVIS_CLICKUP_PERSONAL_LIST_ID || "example-personal-list";
export const CLICKUP_CRM_LEADS_LIST_ID = process.env.OVIS_CLICKUP_CRM_LIST_ID || "example-crm-list";
const CLICKUP_DEFAULT_LIST_ID = process.env.OVIS_CLICKUP_DEFAULT_LIST_ID || "example-inbox-list";
const CLICKUP_ARCHIVED_OR_STALE_LIST_IDS = new Set<string>([]);
const CLICKUP_WRITE_PACING_MS = 650;

const PROJECT_DIRS: Array<{ keys: string[]; label: string; cwd: string; clickupListId?: string }> = [
  { keys: ["frontend", "web", "ui"], label: "frontend", cwd: join(HOME_DIR, "projects/frontend"), clickupListId: CLICKUP_DEFAULT_LIST_ID },
  { keys: ["backend", "api", "server"], label: "backend", cwd: join(HOME_DIR, "projects/backend"), clickupListId: CLICKUP_DEFAULT_LIST_ID },
  { keys: ["ops", "operations", "infra"], label: "ops", cwd: join(HOME_DIR, "projects/ops"), clickupListId: CLICKUP_DEFAULT_LIST_ID },
  { keys: ["crm", "leads", "clients"], label: "crm", cwd: join(HOME_DIR, "projects/crm"), clickupListId: CLICKUP_CRM_LEADS_LIST_ID },
  { keys: ["personal", "notes"], label: "personal", cwd: join(HOME_DIR, "Personal"), clickupListId: CLICKUP_PERSONAL_TASKS_LIST_ID },
  { keys: ["home", "general", "root"], label: "home", cwd: HOME_DIR, clickupListId: CLICKUP_DEFAULT_LIST_ID },
];

export function resolveProjectMapping(rawProject: string | undefined): { label: string; cwd: string; clickupListId: string } {
  const q = (rawProject ?? "").trim().toLowerCase();
  if (q) {
    const exact = PROJECT_DIRS.find((p) => p.keys.some((k) => k === q));
    if (exact) return { label: exact.label, cwd: exact.cwd, clickupListId: exact.clickupListId ?? CLICKUP_DEFAULT_LIST_ID };
    const partial = PROJECT_DIRS.find((p) => p.keys.some((k) => q.includes(k) || k.includes(q)));
    if (partial) return { label: partial.label, cwd: partial.cwd, clickupListId: partial.clickupListId ?? CLICKUP_DEFAULT_LIST_ID };
  }
  return { label: q.replace(/[^a-z0-9-]+/g, "-") || "session", cwd: HOME_DIR, clickupListId: CLICKUP_DEFAULT_LIST_ID };
}

export interface ProcessPermissionRequestArgs {
  requestId?: string;
  decision?: string;
  optionIndex?: number;
  optionLabel?: string;
  customText?: string;
  paneId?: string;
}

export interface PaneStatusChangeEvent {
  paneId: string;
  status: AgentStatus;
  agent?: string | null;
  previousStatus?: AgentStatus | null;
}

export interface PendingPermissionPrompt {
  paneId: string;
  prompt: InteractivePrompt;
  createdAt: number;
}

export interface VoiceToolsDeps {
  voicePipeline?: VoiceContextBroadcaster;
  sessionSnapshot?: () => Promise<SessionSnapshot>;
  serialize?: <T>(paneId: string, task: () => T | Promise<T>) => Promise<T>;
  submitText?: (paneId: string, text: string, payload: string, arrivedAt: number) => Promise<void>;
  paneSendText?: (paneId: string, text: string) => Promise<void>;
  paneSendKeys?: (paneId: string, keys: string[]) => Promise<void>;
  submitDelayMs?: number;
  readPrompt?: (paneId: string) => Promise<{ prompt: InteractivePrompt | null; agent?: string; status?: string }>;
  answerPrompt?: (params: {
    paneId: string;
    promptId: string;
    optionIndex?: number;
    optionIndices?: number[];
    customText?: string;
  }) => Promise<{ ok: boolean; code?: string; message?: string }>;
  getConversation?: (paneId: string) => Promise<Pick<RecognizedConversation, "turns">>;
  paneReadText?: (paneId: string, lines?: number) => Promise<string>;
  noteSubmitted?: (paneId: string, text: string) => void;
  tabCreate?: (options: { workspaceId: string; cwd?: string; label?: string }) => Promise<{ tab: TabInfo; root_pane: PaneInfo }>;
  tabClose?: (tabId: string) => Promise<void>;
  agentStart?: (options: { name: string; kind: string; paneId: string; args?: string[] }) => Promise<unknown>;
  statusSnapshotPath?: string;
  healthSnapshotPath?: string;
  fetchImpl?: typeof fetch;
  clickupApiToken?: string;
  linearApiKey?: string;
  /** Scope for proactive working->done/idle broadcasts: "watched" (default: only panes touched/focused in voice) or "all". */
  proactiveCompletionScope?: "watched" | "all";
  /** Window (ms) for deduplicating identical sendMessageToSession calls to the same resolved paneId (default 5000). */
  sendDedupeWindowMs?: number;
  /** Maximum wait (ms) for a newly spawned agent pane to reach ready state before delivering its initial task (default 12000). */
  spawnReadyTimeoutMs?: number;
  /** Poll interval (ms) while waiting for a newly spawned agent pane to become ready (default 250). */
  spawnReadyPollMs?: number;
  /** Minimum delay (ms) between consecutive ClickUp writes (rate-limit pacing). */
  clickupWritePacingMs?: number;
  /** Injectable sleep helper for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function summarizeConversationTurnsDetailed(
  turns: ConversationTurn[],
  maxChars = MAX_SUMMARY_CHARS
): { text: string; truncated: boolean } | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turn.role !== "assistant") continue;
    const finals = turn.parts
      .filter((part): part is Extract<ConversationTurn["parts"][number], { kind: "text" }> => part.kind === "text" && part.phase === "final_answer")
      .map((part) => part.text.trim())
      .filter(Boolean);
    const texts = finals.length > 0
      ? finals
      : turn.parts
        .filter((part): part is Extract<ConversationTurn["parts"][number], { kind: "text" }> => part.kind === "text")
        .map((part) => part.text.trim())
        .filter(Boolean);
    if (texts.length > 0) {
      const collapsed = texts.join(" ").replace(/\s+/g, " ").trim();
      return { text: truncateText(collapsed, maxChars), truncated: collapsed.length > maxChars };
    }
    const toolSummaries = turn.parts
      .filter((part): part is Extract<ConversationTurn["parts"][number], { kind: "tool" }> => part.kind === "tool")
      .map((part) => part.summary?.trim() || part.name)
      .filter(Boolean);
    if (toolSummaries.length > 0) {
      const collapsed = toolSummaries.slice(-2).join("; ").replace(/\s+/g, " ").trim();
      return { text: truncateText(collapsed, maxChars), truncated: toolSummaries.length > 2 || collapsed.length > maxChars };
    }
  }
  return null;
}

function summarizeConversationTurns(turns: ConversationTurn[], maxChars = MAX_SUMMARY_CHARS): string | null {
  return summarizeConversationTurnsDetailed(turns, maxChars)?.text ?? null;
}

function summarizeRecentConversationHistory(turns: ConversationTurn[], maxTurns = 6): string[] {
  const out: string[] = [];
  for (let i = Math.max(0, turns.length - maxTurns); i < turns.length; i += 1) {
    const turn = turns[i]!;
    const texts = turn.parts
      .filter((part): part is Extract<ConversationTurn["parts"][number], { kind: "text" }> => part.kind === "text")
      .map((part) => part.text.trim())
      .filter(Boolean);
    if (texts.length > 0) {
      out.push(`${turn.role}: ${truncateText(texts.join(" "), 220)}`);
    }
  }
  return out;
}

const TUI_CHROME_PATTERNS: RegExp[] = [
  /^[\s─━═\-_=│┃┌┐└┘├┤┬┴┼╭╮╰╯·•*\u2800-\u28FF\u2580-\u259F]+$/,
  /^[›❯>$%#]\s*$/,
  /^(?:[›❯>]\s*)?Ask\s+Codex\s+to\s+do\s+anything\b/i,
  /^(?:[›❯>]\s*)?Try\s+"[^"]{4,80}"\s*$/i,
  /^OpenAI\s+Codex\b/i,
  /^(?:[›❯>]\s*)?\[Pasted Content\b/i,
  /^(?:[›❯>]\s*)?GPT-[\w.-]+\s+(?:low|medium|high|xhigh)\b|\bGPT-[\w.-]+\s+(?:low|medium|high|xhigh)\s*·/i,
  /⚠\s*\d+\s+warnings?\s*·\s*f2\s+to\s+view/i,
  /\bf2\s+to\s+view\b/i,
  /\b\d+%\s+context\s+left\b/i,
  /\besc\s+to\s+cancel\b/i,
  /\bctrl\+o\s+to\s+expand\b/i,
  /\?\s*for\s+shortcuts\b/i,
  /\bbypass\s+permissions\s+on\b|\bshift\+tab\s+to\s+cycle\b/i,
  /←\s*for\s+agents\b/i,
  /\bGemini\s+\d+[\w\s.-]*·\s*(?:low|medium|high|xhigh)\b/i,
  /\b(?:Opus|Sonnet|Haiku)\s+[\d.]+\b.*\bctx\s+\d+%/i,
  /^✻\s*Crunched\s+for\b/i,
  /^⏵⏵/,
  /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s*(?:Running|Reading|Thinking|Working|Searching|Writing|Editing)/i,
  /^\d+(?:\.\d+)?k\s+in\s*\|\s*\d+(?:\.\d+)?k\s+out\b/i,
];

function stripInlineTuiChrome(line: string): string {
  return line
    .replace(/[\u2800-\u28FF]{3,}/g, " ")
    .replace(/\s*[›❯>]\s*Ask\s+Codex\s+to\s+do\s+anything.*$/i, "")
    .replace(/\s*[─━═]{4,}\s*(?:(?:GPT-[\w.-]+|Gemini\s+\d+|Opus\s+[\d.]+|Sonnet\s+[\d.]+).*)?$/i, "")
    .replace(/\s*⚠\s*\d+\s+warnings?\s*·\s*f2\s+to\s+view.*$/i, "")
    .replace(/\s*\bGPT-[\w.-]+\s+(?:low|medium|high|xhigh)\s*·.*$/i, "")
    .replace(/\s*\bGemini\s+\d+[\w\s.-]*·\s*(?:low|medium|high|xhigh).*$/i, "")
    .replace(/\s*\besc\s+to\s+cancel\b.*$/i, "")
    .trim();
}

export function isTuiChromeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  const nonSpace = trimmed.replace(/\s+/g, "");
  if (nonSpace.length > 0) {
    const brailleCount = (nonSpace.match(/[\u2800-\u28FF]/g) ?? []).length;
    if (brailleCount / nonSpace.length >= 0.4) return true;
  }
  return TUI_CHROME_PATTERNS.some((re) => re.test(trimmed));
}

export function sanitizeScreenLinesForSummary(screen: string): string[] {
  const out: string[] = [];
  for (const rawLine of screen.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const stripped = stripInlineTuiChrome(trimmed);
    if (!stripped || isTuiChromeLine(stripped)) continue;
    out.push(stripped);
  }
  return out;
}

function summarizeScreenTextDetailed(
  screen: string,
  maxChars = MAX_SUMMARY_CHARS
): { text: string; truncated: boolean } | null {
  const lines = sanitizeScreenLinesForSummary(screen);
  if (lines.length === 0) return null;
  const collapsed = lines.slice(-4).join(" ").replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return { text: truncateText(collapsed, maxChars), truncated: lines.length > 4 || collapsed.length > maxChars };
}

/**
 * Maps a binary voice decision ("allow" | "deny") to the best-matching option index on an InteractivePrompt.
 */
export function resolveDecisionOptionIndex(prompt: InteractivePrompt, decision: "allow" | "deny"): number | null {
  const candidateIndices = prompt.options
    .map((_option, index) => index)
    .filter((index) => index !== prompt.custom_option_index);
  if (candidateIndices.length === 0) return null;

  if (decision === "allow") {
    const matched = candidateIndices.find((index) => {
      const label = prompt.options[index]?.label ?? "";
      return !NEGATIVE_PREFIX_RE.test(label) && POSITIVE_OPTION_RE.test(label);
    });
    return matched ?? candidateIndices[0]!;
  }

  const matched = candidateIndices.find((index) => {
    const label = prompt.options[index]?.label ?? "";
    return NEGATIVE_OPTION_RE.test(label);
  });
  return matched ?? candidateIndices[candidateIndices.length - 1]!;
}

/**
 * Maps voice choices (allow/deny, option numbers, labels, or custom text) to the prompt options.
 */
export function resolvePromptOptionChoice(
  prompt: InteractivePrompt,
  args: {
    decision?: string;
    optionIndex?: number;
    optionLabel?: string;
    customText?: string;
  }
): { optionIndex: number | null; customText?: string } {
  const candidateIndices = prompt.options
    .map((_option, index) => index)
    .filter((index) => index !== prompt.custom_option_index);

  // 1. Explicit 0-based option index
  if (typeof args.optionIndex === "number" && args.optionIndex >= 0 && args.optionIndex < prompt.options.length) {
    return { optionIndex: args.optionIndex, customText: args.customText };
  }

  const raw = (args.decision ?? args.optionLabel ?? "").trim();

  // 2. Explicit custom text when custom_option_index exists
  if (args.customText && prompt.custom_option_index !== null && prompt.custom_option_index !== undefined) {
    return { optionIndex: prompt.custom_option_index, customText: args.customText };
  }

  // 3. Positive / Negative allowance decision
  if (raw && (POSITIVE_OPTION_RE.test(raw) || NEGATIVE_OPTION_RE.test(raw))) {
    const isDeny = NEGATIVE_PREFIX_RE.test(raw) || NEGATIVE_OPTION_RE.test(raw);
    const resolved = resolveDecisionOptionIndex(prompt, isDeny ? "deny" : "allow");
    if (resolved !== null) return { optionIndex: resolved };
  }

  // 4. Number match: "1", "option 2", "#1"
  const numMatch = raw.match(/\b(?:option\s*|#)?(\d+)\b/i);
  if (numMatch && numMatch[1]) {
    const parsed = parseInt(numMatch[1], 10) - 1;
    if (parsed >= 0 && parsed < prompt.options.length) {
      return { optionIndex: parsed };
    }
  }

  // 5. Label matching (exact or substring)
  if (raw) {
    const rawLower = raw.toLowerCase();
    for (let i = 0; i < prompt.options.length; i++) {
      const opt = prompt.options[i];
      if (!opt) continue;
      const optLabel = opt.label.toLowerCase();
      const optDesc = opt.description?.toLowerCase() ?? "";
      if (optLabel === rawLower || optLabel.includes(rawLower) || rawLower.includes(optLabel) || (optDesc && optDesc.includes(rawLower))) {
        return { optionIndex: i };
      }
    }
  }

  // 6. If prompt has custom option and user provided arbitrary text
  if (raw && prompt.custom_option_index !== null && prompt.custom_option_index !== undefined) {
    return { optionIndex: prompt.custom_option_index, customText: raw };
  }

  // 7. Default to first candidate
  if (candidateIndices.length > 0) {
    return { optionIndex: candidateIndices[0] ?? null };
  }

  return { optionIndex: null };
}

export interface ResolvedPaneTarget {
  pane: PaneInfo;
  tab?: TabInfo;
  workspace?: WorkspaceInfo;
  title: string;
  tabLabel: string;
  index: number;
}

function normalizePaneKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function normalizeVoicePaneTarget(raw: string): string {
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\b(?:hui\s+critique|agi\s+critique|age\s+y\s+critique|critique)\b/gi, "agy-critic")
    .replace(/\bfix\s+or\b/gi, "fixer")
    .replace(/\b(?:age\s+y|age\s+wise)\b/gi, "agy")
    .replace(/\bweb\s+app\b/gi, "frontend")
    .replace(/^(?:the|my)\s+/i, "")
    .replace(/^(?:session|tab|pane)\s+(?:called|named|code)?\s*/i, "")
    .replace(/\s+(?:pane|tab|session|window|agent)$/i, "")
    .replace(/^(?:codex\s+|code\s+)?(?:double\s+u\s+a|w\.?\s*a\.?|w\s+eight|w8)$/i, "wa")
    .trim();
  return cleaned || raw.trim().toLowerCase();
}

function looksLikeRawPaneId(target: string): boolean {
  return /^(?:pane[-_][a-z0-9_-]+|w[a-z0-9]+:p[a-z0-9]+|p[a-z0-9]{2,})$/i.test(target.trim());
}

/**
 * Resolves a human tab name, pane title, ordinal index, or hex ID to a pane target.
 */
export function resolvePaneInfo(
  target: string | undefined | null,
  snapshot: SessionSnapshot | null | undefined,
  activePaneId?: string | null
): ResolvedPaneTarget | null {
  if (!snapshot || !snapshot.panes || snapshot.panes.length === 0) return null;
  const tabMap = new Map((snapshot.tabs ?? []).map((t) => [t.tab_id, t]));
  const wsMap = new Map((snapshot.workspaces ?? []).map((w) => [w.workspace_id, w]));

  const paneList: ResolvedPaneTarget[] = snapshot.panes.map((p, idx) => {
    const tab = p.tab_id ? tabMap.get(p.tab_id) : undefined;
    const ws = p.workspace_id ? wsMap.get(p.workspace_id) : undefined;
    const tabLabel = tab?.label?.trim() || (tab?.number ? `Tab ${tab.number}` : "");
    const cwdLast = p.cwd ? p.cwd.replace(/\/+$/, "").split("/").pop() : "";

    let title = p.label?.trim();
    if (!title && tabLabel && !/^tab\s+\d+$/i.test(tabLabel)) {
      title = tabLabel;
    }
    if (!title && (p as unknown as { agent_session?: { title?: string } }).agent_session?.title?.trim()) {
      title = (p as unknown as { agent_session?: { title?: string } }).agent_session!.title!.trim();
    }
    if (!title && cwdLast) {
      title = cwdLast;
    }
    if (!title && p.title?.trim()) {
      title = p.title.trim();
    }
    if (!title && (p as unknown as { terminal_title_stripped?: string }).terminal_title_stripped?.trim()) {
      title = (p as unknown as { terminal_title_stripped?: string }).terminal_title_stripped!.trim();
    }
    if (!title) {
      title = tabLabel || `Pane ${p.pane_id}`;
    }

    return {
      pane: p,
      tab,
      workspace: ws,
      title,
      tabLabel,
      index: idx + 1,
    };
  });

  const raw = target?.trim();
  if (!raw) {
    if (activePaneId) {
      const active = paneList.find((entry) => entry.pane.pane_id === activePaneId);
      if (active) return active;
    }
    const focused = paneList.find((entry) => entry.pane.focused);
    return focused ?? paneList[0] ?? null;
  }

  const rawLower = raw.toLowerCase();
  const normalizedTarget = normalizeVoicePaneTarget(raw);
  const standaloneAliases =
    normalizedTarget === "wa"
      ? ["wa", "whatsapp"]
      : normalizedTarget === "whatsapp"
        ? ["whatsapp", "wa"]
        : [normalizedTarget];
  const compactTarget = normalizePaneKey(normalizedTarget);
  const compactTargets = Array.from(new Set([
    ...standaloneAliases.map((alias) => normalizePaneKey(alias)),
    normalizePaneKey(raw),
  ].filter((v) => v.length >= 2)));

  // 1. Exact match by pane_id
  const exactPaneId = paneList.find(
    (entry) =>
      entry.pane.pane_id === raw ||
      entry.pane.pane_id.endsWith(`:${raw}`) ||
      entry.pane.pane_id.toLowerCase() === rawLower
  );
  if (exactPaneId) return exactPaneId;

  // 2. Exact case-insensitive match on tabLabel, title, or pane label (including symmetric standalone aliases like wa <-> whatsapp)
  const exactName = paneList.find(
    (entry) =>
      entry.tabLabel.toLowerCase() === rawLower ||
      entry.title.toLowerCase() === rawLower ||
      standaloneAliases.includes(entry.tabLabel.toLowerCase()) ||
      standaloneAliases.includes(entry.title.toLowerCase()) ||
      (entry.pane.label && (entry.pane.label.toLowerCase() === rawLower || standaloneAliases.includes(entry.pane.label.toLowerCase())))
  );
  if (exactName) return exactName;

  // 3. Normalized alphanumeric match (handles "project alpha" <-> "project-alpha", "agy critic" <-> "agy-critic")
  if (compactTargets.length > 0) {
    const compactExact = paneList.find(
      (entry) =>
        compactTargets.includes(normalizePaneKey(entry.tabLabel)) ||
        compactTargets.includes(normalizePaneKey(entry.title)) ||
        (entry.pane.label ? compactTargets.includes(normalizePaneKey(entry.pane.label)) : false)
    );
    if (compactExact) return compactExact;
  }

  // 4. Pure numeric / ordinal index (ONLY when target is purely an ordinal/index phrase, never "Mars 1" or "NIK-999")
  const pureNumMatch = rawLower.match(/^(?:the\s+)?(?:pane|tab|session)?\s*#?(\d+)$/i);
  if (pureNumMatch && pureNumMatch[1]) {
    const idx = parseInt(pureNumMatch[1], 10);
    if (idx >= 1 && idx <= paneList.length) {
      return paneList[idx - 1]!;
    }
  }
  const ordinals: Record<string, number> = {
    first: 1,
    second: 2,
    third: 3,
    fourth: 4,
    fifth: 5,
    sixth: 6,
    seventh: 7,
    eighth: 8,
    ninth: 9,
    tenth: 10,
    last: paneList.length,
  };
  for (const [word, idx] of Object.entries(ordinals)) {
    if (new RegExp(`^(?:the\\s+)?${word}(?:\\s+(?:pane|tab|session|one))?$`, "i").test(rawLower) && idx >= 1 && idx <= paneList.length) {
      return paneList[idx - 1]!;
    }
  }

  // 5. Substring match on tabLabel or title (raw or normalized alphanumeric, prioritized over agent name)
  if (compactTarget.length >= 3) {
    const subHuman = paneList.find((entry) => {
      const tabCompact = normalizePaneKey(entry.tabLabel);
      const titleCompact = normalizePaneKey(entry.title);
      return (
        (entry.tabLabel && entry.tabLabel.toLowerCase().includes(normalizedTarget)) ||
        (entry.title && entry.title.toLowerCase().includes(normalizedTarget)) ||
        (tabCompact.length >= 3 && (tabCompact.includes(compactTarget) || compactTarget.includes(tabCompact))) ||
        (titleCompact.length >= 3 && (titleCompact.includes(compactTarget) || compactTarget.includes(titleCompact)))
      );
    });
    if (subHuman) return subHuman;
  }

  // 6. Agent-name fallback ONLY when target explicitly asks for an agent kind
  if (/^(?:claude|codex|agy|antigravity)$/.test(compactTarget)) {
    const agentMatch = paneList.find(
      (entry) => entry.pane.agent && normalizePaneKey(entry.pane.agent) === (compactTarget === "antigravity" ? "agy" : compactTarget)
    );
    if (agentMatch) return agentMatch;
  }

  // 7. No match found
  return null;
}

/**
 * Creates a prompt-answering function backed by Ovis's native handlePromptRequest.
 */
export function createPromptAnswerHandler(options: PromptRequestOptions = {}) {
  return async ({
    paneId,
    promptId,
    optionIndex,
    optionIndices,
    customText,
  }: {
    paneId: string;
    promptId: string;
    optionIndex?: number;
    optionIndices?: number[];
    customText?: string;
  }): Promise<{ ok: boolean; code?: string; message?: string }> => {
    const body: Record<string, unknown> = {
      pane_id: paneId,
      prompt_id: promptId,
    };
    if (optionIndex !== undefined) body.option_index = optionIndex;
    if (optionIndices !== undefined) body.option_indices = optionIndices;
    if (customText !== undefined) body.custom_text = customText;

    const request = new Request("http://localhost/api/pane/prompt/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const response = await handlePromptRequest(request, new URL(request.url), options);
    if (!response) {
      return { ok: false, code: "prompt_not_found", message: "Prompt handler did not match request." };
    }
    if (response.ok) return { ok: true };
    const payload = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    return {
      ok: false,
      code: payload?.error?.code ?? `http_${response.status}`,
      message: payload?.error?.message ?? `Prompt answer failed with status ${response.status}`,
    };
  };
}

/**
 * Bridges Voice Brain tool calls (`sendMessageToSession`, `processPermissionRequest`) and
 * proactive agent status notifications into Ovis/herdr terminal panes.
 */
export class VoiceToolsService {
  private readonly voicePipeline?: VoiceContextBroadcaster;
  private readonly getSnapshot: () => Promise<SessionSnapshot>;
  private readonly serialize: <T>(paneId: string, task: () => T | Promise<T>) => Promise<T>;
  private readonly submitTextFn?: (paneId: string, text: string, payload: string, arrivedAt: number) => Promise<void>;
  private readonly sendTextFn: (paneId: string, text: string) => Promise<void>;
  private readonly sendKeysFn: (paneId: string, keys: string[]) => Promise<void>;
  private readonly submitDelayMs: number;
  private readonly readPromptFn: (paneId: string) => Promise<{ prompt: InteractivePrompt | null; agent?: string; status?: string }>;
  private readonly answerPromptFn: (params: {
    paneId: string;
    promptId: string;
    optionIndex?: number;
    optionIndices?: number[];
    customText?: string;
  }) => Promise<{ ok: boolean; code?: string; message?: string }>;
  private readonly getConversationFn: (paneId: string) => Promise<Pick<RecognizedConversation, "turns">>;
  private readonly readScreenTextFn: (paneId: string, lines?: number) => Promise<string>;
  private readonly noteSubmittedFn: (paneId: string, text: string) => void;
  private readonly tabCreateFn: (options: { workspaceId: string; cwd?: string; label?: string }) => Promise<{ tab: TabInfo; root_pane: PaneInfo }>;
  private readonly tabCloseFn: (tabId: string) => Promise<void>;
  private readonly agentStartFn: (options: { name: string; kind: string; paneId: string; args?: string[] }) => Promise<unknown>;
  private readonly statusSnapshotPath: string;
  private readonly healthSnapshotPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clickupApiToken?: string;
  private readonly linearApiKey?: string;
  private readonly proactiveCompletionScope: "watched" | "all";
  private readonly sendDedupeWindowMs: number;
  private readonly spawnReadyTimeoutMs: number;
  private readonly spawnReadyPollMs: number;
  private readonly clickupWritePacingMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private readonly pendingPrompts = new Map<string, PendingPermissionPrompt>();
  private readonly notifiedPromptIds = new Set<string>();
  private readonly lastStatusByPane = new Map<string, AgentStatus>();
  private readonly lastCompletionByPane = new Map<string, { summary: string; at: number }>();
  private readonly completionBaselineByPane = new Map<string, { bodyKey: string; at: number }>();
  private readonly watchedPaneIds = new Set<string>();
  private readonly recentUpdates: RecentVoiceUpdate[] = [];
  private readonly recentSendsByPane = new Map<string, { normalizedMessage: string; at: number }>();
  private readonly defaultSerializeTails = new Map<string, Promise<unknown>>();
  private clickupWriteTail: Promise<unknown> = Promise.resolve();
  private lastClickupWriteAt = 0;
  private updateSeq = 0;
  private lastInteractedPaneId: string | null = null;

  constructor(deps: VoiceToolsDeps = {}) {
    this.voicePipeline = deps.voicePipeline;
    this.getSnapshot = deps.sessionSnapshot ?? (() => sessionSnapshot());
    this.serialize = deps.serialize ?? (<T>(paneId: string, task: () => T | Promise<T>): Promise<T> => {
      const prev = this.defaultSerializeTails.get(paneId) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(() => task());
      const settled = next.then(() => undefined, () => undefined);
      this.defaultSerializeTails.set(paneId, settled);
      void settled.finally(() => {
        if (this.defaultSerializeTails.get(paneId) === settled) {
          this.defaultSerializeTails.delete(paneId);
        }
      });
      return next;
    });
    this.submitTextFn = deps.submitText;
    this.sendTextFn = deps.paneSendText ?? ((paneId, text) => paneSendText(paneId, text));
    this.sendKeysFn = deps.paneSendKeys ?? ((paneId, keys) => paneSendKeys(paneId, keys));
    this.submitDelayMs = deps.submitDelayMs ?? DEFAULT_SUBMIT_DELAY_MS;
    this.readPromptFn = deps.readPrompt ?? ((paneId) => readPrompt(paneId));
    this.answerPromptFn = deps.answerPrompt ?? createPromptAnswerHandler({ serialize: this.serialize });
    this.getConversationFn = deps.getConversation ?? ((paneId) => paneConversation(paneId));
    this.readScreenTextFn = deps.paneReadText ?? (async (paneId, lines = 30) => {
      const clamped = Math.max(10, Math.min(150, lines));
      if (clamped > 25) {
        try {
          const recent = await paneRead({ paneId, source: "recent", format: "text", lines: clamped });
          if (recent.text?.trim()) return recent.text;
        } catch {
          // Fall back to visible viewport
        }
      }
      return (await paneRead({ paneId, source: "visible", format: "text", lines: clamped })).text;
    });
    this.noteSubmittedFn = deps.noteSubmitted ?? ((paneId, text) => noteSubmitted(paneId, text));
    this.tabCreateFn = deps.tabCreate ?? ((opts) => tabCreate(opts));
    this.tabCloseFn = deps.tabClose ?? ((tabId) => tabClose(tabId));
    this.agentStartFn = deps.agentStart ?? ((opts) => agentStart(opts));
    this.statusSnapshotPath = deps.statusSnapshotPath ?? join(HOME_DIR, ".local/share/status-alerts/status.json");
    this.healthSnapshotPath = deps.healthSnapshotPath ?? join(HOME_DIR, ".local/share/health-watch/health.json");
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.clickupApiToken = deps.clickupApiToken;
    this.linearApiKey = deps.linearApiKey;
    this.proactiveCompletionScope = deps.proactiveCompletionScope ?? "watched";
    this.sendDedupeWindowMs = deps.sendDedupeWindowMs ?? DEFAULT_SEND_DEDUPE_WINDOW_MS;
    this.spawnReadyTimeoutMs = deps.spawnReadyTimeoutMs ?? DEFAULT_SPAWN_READY_TIMEOUT_MS;
    this.spawnReadyPollMs = deps.spawnReadyPollMs ?? DEFAULT_SPAWN_READY_POLL_MS;
    this.clickupWritePacingMs = deps.clickupWritePacingMs ?? CLICKUP_WRITE_PACING_MS;
    this.sleepFn = deps.sleep ?? ((ms) => Bun.sleep(ms));
  }

  watchPane(paneId: string | null | undefined): void {
    const trimmed = paneId?.trim();
    if (!trimmed) return;
    this.watchedPaneIds.add(trimmed);
  }

  isPaneWatched(paneId: string): boolean {
    return this.watchedPaneIds.has(paneId.trim());
  }

  getRecentUpdates(maxAgeMs = 10 * 60_000, limit = 8): RecentVoiceUpdate[] {
    const cutoff = Date.now() - maxAgeMs;
    return this.recentUpdates
      .filter((entry) => Date.parse(entry.at) >= cutoff)
      .slice(-limit)
      .reverse();
  }

  private recordRecentUpdate(entry: Omit<RecentVoiceUpdate, "id" | "at">): RecentVoiceUpdate {
    this.updateSeq += 1;
    const record: RecentVoiceUpdate = {
      id: `upd-${this.updateSeq}`,
      at: new Date().toISOString(),
      ...entry,
    };
    this.recentUpdates.push(record);
    const cutoff = Date.now() - RECENT_UPDATE_RETENTION_MS;
    while (
      this.recentUpdates.length > MAX_RECENT_UPDATES ||
      (this.recentUpdates.length > 0 && Date.parse(this.recentUpdates[0]!.at) < cutoff)
    ) {
      this.recentUpdates.shift();
    }
    return record;
  }

  getPendingPrompt(requestId: string): PendingPermissionPrompt | undefined {
    return this.pendingPrompts.get(requestId);
  }

  async handleToolCall(toolCall: VoiceBrainToolCall, context: VoiceToolContext): Promise<unknown> {
    switch (toolCall.name) {
      case "getPortfolioSnapshot":
        return this.getPortfolioSnapshot();
      case "spawnProjectSession":
        return this.spawnProjectSession((toolCall.arguments ?? {}) as SpawnProjectSessionArgs);
      case "managePane":
        return this.managePane((toolCall.arguments ?? {}) as ManagePaneArgs, context);
      case "manageTasks":
        return this.manageTasks((toolCall.arguments ?? {}) as ManageTasksArgs);
      case "sendMessageToSession":
        return this.sendMessageToSession((toolCall.arguments ?? {}) as SendMessageToSessionArgs, context);
      case "getPaneContext":
        return this.getPaneContext((toolCall.arguments ?? {}) as { paneId?: string; lines?: number }, context);
      case "listPanes":
        return this.listPanes();
      case "switchActivePane":
        return this.switchActivePane((toolCall.arguments ?? {}) as { paneId?: string }, context);
      case "processPermissionRequest":
        return this.processPermissionRequest((toolCall.arguments ?? {}) as ProcessPermissionRequestArgs, context);
      case "skip_turn":
        return { ok: true, skipped: true };
      default:
        return {
          ok: false,
          error: "unknown_tool",
          message: `Unknown voice tool "${toolCall.name}".`,
        } satisfies VoiceToolResult;
    }
  }

  async getPortfolioSnapshot(): Promise<VoiceToolResult & {
    blocked?: Array<{ name: string; agent?: string }>;
    working?: Array<{ name: string; agent?: string }>;
    idle?: Array<{ name: string; agent?: string }>;
    quotas?: Record<string, string>;
    gpus?: Array<{ name: string; state: string; model?: string | null }>;
    runningJobs?: number;
    recentUpdates?: RecentVoiceUpdate[];
    spokenSummary?: string;
  }> {
    const blocked: Array<{ name: string; agent?: string }> = [];
    const working: Array<{ name: string; agent?: string }> = [];
    const idle: Array<{ name: string; agent?: string }> = [];

    try {
      const snapshot = await this.getSnapshot();
      for (const p of snapshot?.panes ?? []) {
        const resolved = resolvePaneInfo(p.pane_id, snapshot);
        const name = resolved?.tabLabel || resolved?.title || p.title || "session";
        const agent = p.agent ?? undefined;
        const st = (p as unknown as { agent_status?: string; status?: string }).agent_status ?? "idle";
        if (st === "blocked" || st === "waiting") {
          blocked.push({ name, agent });
        } else if (st === "working" || st === "running") {
          working.push({ name, agent });
        } else {
          idle.push({ name, agent });
        }
      }
    } catch {
      // Continue with status/health files if Herdr snapshot unavailable
    }

    let runningJobs = 0;
    const gpus: Array<{ name: string; state: string; model?: string | null }> = [];
    if (existsSync(this.statusSnapshotPath)) {
      try {
        const st = JSON.parse(readFileSync(this.statusSnapshotPath, "utf8")) as {
          jobs?: { rows?: unknown[] };
          gpu?: { servers?: Array<{ name: string; state: string; model?: string | null }> };
        };
        runningJobs = Array.isArray(st.jobs?.rows) ? st.jobs!.rows!.length : 0;
        if (Array.isArray(st.gpu?.servers)) {
          for (const g of st.gpu.servers) {
            gpus.push({ name: g.name, state: g.state, model: g.model });
          }
        }
      } catch {
        // Ignore malformed snapshot
      }
    }

    const quotas: Record<string, string> = {};
    const infraDown: string[] = [];
    const IGNORED_SLEEP_DEVICES = new Set(["tailscale macbook", "tailscale fit", "ssh mac"]);
    if (existsSync(this.healthSnapshotPath)) {
      try {
        const hw = JSON.parse(readFileSync(this.healthSnapshotPath, "utf8")) as {
          checks?: Array<{ name: string; status: string; text: string }>;
        };
        for (const c of hw.checks ?? []) {
          if (c.name.startsWith("quota ")) {
            quotas[c.name] = `${c.status}: ${c.text}`;
          } else if (c.status === "down" && !IGNORED_SLEEP_DEVICES.has(c.name)) {
            infraDown.push(c.name);
          }
        }
      } catch {
        // Ignore malformed health file
      }
    }

    const parts: string[] = [];
    if (blocked.length > 0) {
      parts.push(`${blocked.length} session${blocked.length > 1 ? "s" : ""} waiting for you: ${blocked.slice(0, 3).map((b) => b.name).join(", ")}.`);
    } else {
      parts.push("Nothing blocked right now.");
    }
    if (working.length > 0) {
      parts.push(`${working.length} working: ${working.slice(0, 4).map((w) => w.name).join(", ")}.`);
    }
    if (idle.length > 0) {
      parts.push(`${idle.length} idle.`);
    }
    const quotaBits = Object.entries(quotas)
      .filter(([k]) => k.startsWith("quota "))
      .map(([k, v]) => `${k.replace("quota ", "")} ${v.replace(/^ok:\s*|^down:\s*/i, "")}`);
    if (quotaBits.length > 0) {
      parts.push(`Quotas: ${quotaBits.join(", ")}.`);
    }
    if (infraDown.length > 0) {
      parts.push(`Down: ${infraDown.join(", ")}.`);
    }

    const recentUpdates = this.getRecentUpdates();
    return {
      ok: true,
      status: "done",
      blocked,
      working,
      idle,
      runningJobs,
      gpus,
      quotas,
      recentUpdates,
      spokenSummary: parts.join(" "),
    };
  }

  private async waitForSpawnedPaneReady(
    paneId: string,
    agentKind: string
  ): Promise<{ state: "ready" | "blocked" | "failed" | "timeout"; detail?: string }> {
    const deadline = Date.now() + Math.max(0, this.spawnReadyTimeoutMs);
    const pollMs = Math.max(10, this.spawnReadyPollMs);

    while (true) {
      let pane: PaneInfo | undefined;
      try {
        const snap = await this.getSnapshot();
        pane = (snap.panes ?? []).find((p) => p.pane_id === paneId);
      } catch {
        // Keep polling until deadline
      }

      const paneStatus = (pane as unknown as { agent_status?: string } | undefined)?.agent_status;
      const paneAgent = pane?.agent?.toLowerCase();
      const screen = await this.readScreenTextFn(paneId, 15).catch(() => "");

      if (paneStatus === "blocked" || paneStatus === "waiting") {
        const prompt = await this.readPromptFn(paneId).then((r) => r.prompt).catch(() => null);
        return { state: "blocked", detail: prompt?.question ?? "waiting for startup approval" };
      }
      if (paneStatus === "ended" || paneStatus === "error") {
        return { state: "failed", detail: `${agentKind} exited during startup (${paneStatus})` };
      }
      if (screen && STARTUP_BLOCKER_RE.test(screen)) {
        const blockerLine = screen
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => STARTUP_BLOCKER_RE.test(line));
        return { state: "blocked", detail: blockerLine ?? "startup trust or sign-in prompt" };
      }

      const agentMatched = paneAgent === agentKind;
      if (agentMatched && (paneStatus === "idle" || paneStatus === "done")) {
        return { state: "ready" };
      }
      // Require agentMatched for screen-prompt fallback so a bare shell prompt (e.g. zsh `❯ `)
      // before the agent boots never false-triggers ready.
      if (agentMatched && paneStatus !== "working" && screen && STARTUP_READY_PROMPT_RE.test(screen)) {
        return { state: "ready" };
      }

      if (Date.now() >= deadline) {
        return { state: "timeout" };
      }
      await this.sleepFn(pollMs);
    }
  }

  async spawnProjectSession(args: SpawnProjectSessionArgs): Promise<VoiceToolResult & { cwd?: string; agent?: string; reused?: boolean }> {
    const rawProject = (args?.project ?? "").trim();
    if (!rawProject) {
      return { ok: false, error: "missing_project", message: "Tell me which project to open, like frontend, backend, or ops." };
    }
    const mapping = resolveProjectMapping(rawProject);
    const agentKind = /^(codex|agy|claude)$/i.test((args?.agent ?? "").trim())
      ? (args!.agent!.trim().toLowerCase())
      : "claude";
    const task = (args?.task ?? "").trim();
    const requestedTabName = (args?.tabName ?? "").trim();

    try {
      const snapshot = await this.getSnapshot();
      // Prevent duplicate tabs unless forceNew=true, while NEVER hijacking protected coordinator tabs
      // (like Fixer) or unrelated tabs when a specific tabName was requested.
      if (!args?.forceNew) {
        const requestedNorm = requestedTabName.toLowerCase();
        const existing = (snapshot.panes ?? []).find((p) => {
          const sameCwd = p.cwd && p.cwd.replace(/\/+$/, "") === mapping.cwd.replace(/\/+$/, "");
          const st = (p as unknown as { agent_status?: string }).agent_status ?? "idle";
          const sameAgent = !p.agent || p.agent.toLowerCase() === agentKind;
          if (!sameCwd || !sameAgent || (st !== "idle" && st !== "done")) return false;
          const resolved = resolvePaneInfo(p.pane_id, snapshot);
          const tabLabel = (resolved?.tabLabel || "").trim();
          const title = (resolved?.title || "").trim();
          if (PROTECTED_AUTO_REUSE_TAB_RE.test(tabLabel) || PROTECTED_AUTO_REUSE_TAB_RE.test(title)) {
            return false;
          }
          if (requestedNorm) {
            return tabLabel.toLowerCase() === requestedNorm || title.toLowerCase() === requestedNorm;
          }
          return true;
        });
        if (existing) {
          const resolved = resolvePaneInfo(existing.pane_id, snapshot);
          const title = resolved?.tabLabel || resolved?.title || mapping.label;
          this.lastInteractedPaneId = existing.pane_id;
          this.watchPane(existing.pane_id);
          if (task) {
            const sendRes = await this.sendMessageToSession({ paneId: existing.pane_id, message: task }, { roomName: "spawn", activePaneId: existing.pane_id });
            if (!sendRes.ok) {
              return {
                ok: false,
                error: sendRes.error ?? "task_send_failed",
                delivered: false,
                paneId: existing.pane_id,
                title,
                tabName: title,
                cwd: mapping.cwd,
                agent: agentKind,
                reused: true,
                message: `Reused your idle "${title}" session, but delivering your task failed: ${sendRes.message ?? sendRes.error ?? "unknown error"}`,
              };
            }
            return {
              ok: true,
              status: "done",
              delivered: true,
              paneId: existing.pane_id,
              title,
              tabName: title,
              cwd: mapping.cwd,
              agent: agentKind,
              reused: true,
              message: `Reused your idle "${title}" session and delivered your task.`,
            };
          }
          return { ok: true, status: "done", paneId: existing.pane_id, title, tabName: title, cwd: mapping.cwd, agent: agentKind, reused: true, message: `You already have an idle "${title}" session open; switched focus to it.` };
        }
      }

      const workspaceId = snapshot.workspaces?.[0]?.workspace_id;
      if (!workspaceId) {
        return { ok: false, error: "no_workspace", message: "No Herdr workspace is open to create a tab." };
      }

      const label = requestedTabName || `${mapping.label}-${agentKind}`;
      const created = await this.tabCreateFn({ workspaceId, cwd: mapping.cwd, label });
      const newPaneId = created.root_pane.pane_id;

      try {
        await this.agentStartFn({ name: label.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 28), kind: agentKind, paneId: newPaneId });
      } catch {
        // Retry with unique name if agent_name_taken
        const uniqueName = `${mapping.label.slice(0, 16)}-${agentKind}-${Date.now() % 1000}`;
        await this.agentStartFn({ name: uniqueName, kind: agentKind, paneId: newPaneId });
      }

      this.lastInteractedPaneId = newPaneId;
      // Only watch for completion once a task is actually delivered; booting an empty CLI to
      // its idle prompt should not emit a bogus completion alert.
      if (task) {
        this.watchPane(newPaneId);
        const readiness = await this.waitForSpawnedPaneReady(newPaneId, agentKind);
        if (readiness.state === "blocked") {
          return {
            ok: true,
            status: "needs_approval",
            delivered: false,
            paneId: newPaneId,
            title: label,
            tabName: label,
            cwd: mapping.cwd,
            agent: agentKind,
            reused: false,
            message: `Started fresh ${agentKind} session "${label}", but it is waiting on a startup prompt${readiness.detail ? ` (${truncateText(readiness.detail, 120)})` : ""} so your task was not delivered yet.`,
          };
        }
        if (readiness.state === "failed") {
          return {
            ok: false,
            error: "agent_exited",
            delivered: false,
            paneId: newPaneId,
            title: label,
            tabName: label,
            cwd: mapping.cwd,
            agent: agentKind,
            reused: false,
            message: `Fresh ${agentKind} session "${label}" stopped before becoming ready (${readiness.detail ?? "exited"}); your task was not delivered.`,
          };
        }
        if (readiness.state === "timeout") {
          return {
            ok: true,
            status: "started_not_ready",
            delivered: false,
            paneId: newPaneId,
            title: label,
            tabName: label,
            cwd: mapping.cwd,
            agent: agentKind,
            reused: false,
            message: `Started fresh ${agentKind} session "${label}", but it did not become ready for input within ${Math.max(1, Math.round(this.spawnReadyTimeoutMs / 1000))}s so your task was not delivered yet.`,
          };
        }
        if (this.submitDelayMs > 0) {
          await this.sleepFn(Math.min(200, this.submitDelayMs));
        }
        const sendRes = await this.sendMessageToSession({ paneId: newPaneId, message: task }, { roomName: "spawn", activePaneId: newPaneId });
        if (!sendRes.ok) {
          return {
            ok: false,
            error: sendRes.error ?? "task_send_failed",
            delivered: false,
            paneId: newPaneId,
            title: label,
            tabName: label,
            cwd: mapping.cwd,
            agent: agentKind,
            reused: false,
            message: `Started fresh ${agentKind} session "${label}", but delivering your task failed: ${sendRes.message ?? sendRes.error ?? "unknown error"}`,
          };
        }
        return {
          ok: true,
          status: "done",
          delivered: true,
          paneId: newPaneId,
          title: label,
          tabName: label,
          cwd: mapping.cwd,
          agent: agentKind,
          reused: false,
          message: `Started a fresh ${agentKind} session "${label}" and delivered your task.`,
        };
      }
      return { ok: true, status: "done", paneId: newPaneId, title: label, tabName: label, cwd: mapping.cwd, agent: agentKind, reused: false, message: `Started a fresh ${agentKind} session "${label}".` };
    } catch (error) {
      return { ok: false, error: "spawn_failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  async managePane(args: ManagePaneArgs, context: VoiceToolContext): Promise<VoiceToolResult> {
    const action = (args?.action ?? "").trim().toLowerCase();
    const target = (args?.paneId ?? "").trim();
    if (!["stop", "restart", "close"].includes(action)) {
      return { ok: false, error: "invalid_action", message: "Action must be stop, restart, or close." };
    }
    try {
      const snapshot = await this.getSnapshot();
      const resolved = resolvePaneInfo(target || context?.activePaneId, snapshot, context?.activePaneId);
      if (!resolved) {
        return { ok: false, error: "pane_not_found", message: `Could not find session "${target || "active"}".` };
      }
      const paneId = resolved.pane.pane_id;
      const name = resolved.tabLabel || resolved.title;

      if (action === "stop") {
        await this.sendKeysFn(paneId, ["C-c"]);
        this.watchPane(paneId);
        return { ok: true, status: "done", paneId, title: name, message: `Sent stop interrupt to ${name}.` };
      }

      if (action === "close") {
        if ((snapshot.tabs?.length ?? 0) <= 1) {
          return { ok: false, error: "last_tab", message: `Refused to close ${name} because it is the only open tab.` };
        }
        if (!resolved.tab?.tab_id) {
          return { ok: false, error: "missing_tab_id", message: `Could not find tab ID for ${name}.` };
        }
        await this.tabCloseFn(resolved.tab.tab_id);
        this.watchedPaneIds.delete(paneId);
        this.recentSendsByPane.delete(paneId);
        return { ok: true, status: "done", paneId, title: name, message: `Closed ${name}.` };
      }

      // action === "restart"
      const kind = /^(codex|agy|claude)$/i.test((args?.agent ?? "").trim())
        ? args!.agent!.trim().toLowerCase()
        : (resolved.pane.agent?.toLowerCase() || "claude");
      await this.sendKeysFn(paneId, ["C-c"]);
      await Bun.sleep(200);
      await this.sendKeysFn(paneId, ["C-u"]);
      await Bun.sleep(150);
      try {
        await this.agentStartFn({ name: `${name.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 18)}-${Date.now() % 1000}`, kind, paneId });
      } catch {
        await this.sendTextFn(paneId, kind);
        await Bun.sleep(this.submitDelayMs);
        await this.sendKeysFn(paneId, ["Enter"]);
      }
      this.lastInteractedPaneId = paneId;
      this.watchPane(paneId);
      return { ok: true, status: "done", paneId, title: name, message: `Restarted ${kind} in ${name}.` };
    } catch (error) {
      return { ok: false, error: "manage_pane_failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  async manageTasks(args: ManageTasksArgs): Promise<VoiceToolResult & { items?: Array<{ key: string; title: string; state: string }>; taskUrl?: string }> {
    const action = (args?.action ?? "").trim().toLowerCase();
    const creds = loadVoiceCredentials();
    const clickupToken = this.clickupApiToken ?? creds.clickupApiToken;
    const linearKey = this.linearApiKey ?? creds.linearApiKey;

    if (action === "create_clickup") {
      if (!clickupToken) {
        return { ok: false, error: "missing_clickup_token", message: "ClickUp API token is not configured." };
      }
      // Strip any Linear ticket IDs to keep ClickUp task titles clean.
      const cleanTitle = (args?.title ?? "").replace(/\b(?:NIK|GEO|TYA|POC|DIV|SIB|ALN)-\d+\b/gi, "").replace(/\s+/g, " ").trim();
      if (!cleanTitle) {
        return { ok: false, error: "missing_title", message: "Tell me the task title to capture in ClickUp." };
      }
      const mapping = resolveProjectMapping(args?.project);
      // Never write to archived folders or stale pre-NIK-843 list IDs.
      const safeListId = CLICKUP_ARCHIVED_OR_STALE_LIST_IDS.has(mapping.clickupListId)
        ? CLICKUP_PERSONAL_TASKS_LIST_ID
        : mapping.clickupListId;
      // Never emit reserved "linear" tag into ClickUp tasks.
      const tags =
        safeListId === CLICKUP_PERSONAL_TASKS_LIST_ID
          ? ["founder-action", "voice-capture"]
          : safeListId === CLICKUP_CRM_LEADS_LIST_ID
            ? ["crm", "voice-capture"]
            : ["inbox", "voice-capture"];
      const runPacedWrite = async (): Promise<VoiceToolResult & { taskUrl?: string }> => {
        const elapsed = Date.now() - this.lastClickupWriteAt;
        if (this.lastClickupWriteAt > 0 && elapsed < this.clickupWritePacingMs) {
          await this.sleepFn(this.clickupWritePacingMs - elapsed);
        }
        try {
          const resp = await this.fetchImpl(`https://api.clickup.com/api/v2/list/${safeListId}/task`, {
            method: "POST",
            headers: { Authorization: clickupToken, "Content-Type": "application/json" },
            body: JSON.stringify({
              name: cleanTitle,
              description: (args?.description ?? "").trim(),
              tags,
            }),
          });
          this.lastClickupWriteAt = Date.now();
          if (resp.status === 429) {
            return { ok: false, error: "clickup_rate_limited", message: "ClickUp rate limit reached; try again in a minute." };
          }
          if (!resp.ok) {
            return { ok: false, error: `clickup_http_${resp.status}`, message: `ClickUp returned HTTP ${resp.status}.` };
          }
          const data = (await resp.json()) as { id?: string; url?: string };
          return { ok: true, status: "done", taskUrl: data.url, message: `Captured "${cleanTitle}" in ClickUp under ${mapping.label}.` };
        } catch (error) {
          return { ok: false, error: "clickup_error", message: error instanceof Error ? error.message : String(error) };
        }
      };
      const next = this.clickupWriteTail.catch(() => undefined).then(() => runPacedWrite());
      this.clickupWriteTail = next.then(() => undefined, () => undefined);
      return next;
    }

    if (action === "list_waiting") {
      if (!linearKey) {
        return { ok: false, error: "missing_linear_key", message: "Linear API key is not configured." };
      }
      try {
        const resp = await this.fetchImpl("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: linearKey, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query { issues(first: 10, filter: { state: { name: { eq: "Waiting" } } }, orderBy: updatedAt) { nodes { identifier title state { name } } } }`,
          }),
        });
        if (!resp.ok) {
          return { ok: false, error: `linear_http_${resp.status}`, message: `Linear returned HTTP ${resp.status}.` };
        }
        const data = (await resp.json()) as { data?: { issues?: { nodes?: Array<{ identifier: string; title: string; state?: { name?: string } }> } } };
        const items = (data.data?.issues?.nodes ?? []).map((n) => ({
          key: n.identifier,
          title: n.title,
          state: n.state?.name ?? "Waiting",
        }));
        if (items.length === 0) {
          return { ok: true, status: "done", items: [], message: "Nothing is waiting for your approval in Linear right now." };
        }
        const summary = items.slice(0, 4).map((i) => `${i.title} (${i.key})`).join(", ");
        return { ok: true, status: "done", items, message: `${items.length} item${items.length > 1 ? "s" : ""} waiting in Linear: ${summary}.` };
      } catch (error) {
        return { ok: false, error: "linear_error", message: error instanceof Error ? error.message : String(error) };
      }
    }

    if (action === "comment_linear") {
      if (!linearKey) {
        return { ok: false, error: "missing_linear_key", message: "Linear API key is not configured." };
      }
      const key = (args?.issueKey ?? "").trim().toUpperCase();
      const body = (args?.description ?? args?.title ?? "").trim();
      if (!key || !body) {
        return { ok: false, error: "missing_args", message: "Need both the Linear issue key and your message." };
      }
      try {
        const lookup = await this.fetchImpl("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: linearKey, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `query($id: String!) { issue(id: $id) { id identifier title } }`,
            variables: { id: key },
          }),
        });
        const lookupJson = (await lookup.json()) as { data?: { issue?: { id: string; identifier: string; title: string } } };
        const issue = lookupJson.data?.issue;
        if (!issue) {
          return { ok: false, error: "issue_not_found", message: `Could not find Linear issue ${key}.` };
        }
        const commentResp = await this.fetchImpl("https://api.linear.app/graphql", {
          method: "POST",
          headers: { Authorization: linearKey, "Content-Type": "application/json" },
          body: JSON.stringify({
            query: `mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }`,
            variables: { issueId: issue.id, body: `User (via Rich voice): ${body}` },
          }),
        });
        if (!commentResp.ok) {
          return { ok: false, error: `linear_http_${commentResp.status}`, message: `Linear comment failed with HTTP ${commentResp.status}.` };
        }
        return { ok: true, status: "done", message: `Posted your reply to "${issue.title}".` };
      } catch (error) {
        return { ok: false, error: "linear_error", message: error instanceof Error ? error.message : String(error) };
      }
    }

    return { ok: false, error: "invalid_action", message: "manageTasks action must be create_clickup, list_waiting, or comment_linear." };
  }

  async listPanes(): Promise<VoiceToolResult & {
    panes?: Array<{
      index?: number;
      paneId: string;
      title: string;
      tabName?: string;
      workspace?: string;
      agent?: string;
      status?: string;
      focused: boolean;
    }>;
  }> {
    try {
      const snapshot = await this.getSnapshot();
      const wsMap = new Map((snapshot?.workspaces ?? []).map((w) => [w.workspace_id, w]));

      const panes = (snapshot?.panes ?? []).map((p, idx) => {
        const resolved = resolvePaneInfo(p.pane_id, snapshot);
        const ws = p.workspace_id ? wsMap.get(p.workspace_id) : undefined;
        const entry: {
          paneId: string;
          title: string;
          agent?: string;
          status?: string;
          focused: boolean;
          index?: number;
          tabName?: string;
          workspace?: string;
        } = {
          paneId: p.pane_id,
          title: resolved?.title || p.title || `Pane ${p.pane_id}`,
          agent: p.agent ?? undefined,
          status: (p as unknown as { agent_status?: string; status?: string }).agent_status ?? (p as unknown as { agent_status?: string; status?: string }).status ?? undefined,
          focused: Boolean(p.focused),
        };
        if (resolved?.tabLabel) {
          entry.index = idx + 1;
          entry.tabName = resolved.tabLabel;
        }
        if (ws?.label?.trim()) {
          entry.workspace = ws.label.trim();
        }
        return entry;
      });
      return {
        ok: true,
        status: "done",
        panes,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof HerdrError ? error.code : "list_panes_failed",
        message: error instanceof Error ? error.message : "Failed to list terminal panes.",
      };
    }
  }

  async getPaneContext(
    args: { paneId?: string; lines?: number } = {},
    context: VoiceToolContext
  ): Promise<VoiceToolResult & {
    paneId?: string;
    title?: string;
    tabName?: string;
    agent?: string;
    agentStatus?: string;
    status?: string;
    output?: string;
    latestAnswer?: string;
  }> {
    const explicitTarget = typeof args?.paneId === "string" && args.paneId.trim() ? args.paneId.trim() : null;
    const contextPaneId = typeof context?.activePaneId === "string" && context.activePaneId.trim() ? context.activePaneId.trim() : null;
    const fallbackPaneId = contextPaneId ?? this.lastInteractedPaneId;
    let resolvedFrom: "explicit" | "active_pane" | "last_interacted" | "focused_fallback" = explicitTarget
      ? "explicit"
      : contextPaneId
        ? "active_pane"
        : this.lastInteractedPaneId
          ? "last_interacted"
          : "focused_fallback";

    let targetPaneId: string | null = null;
    let targetAgent: string | undefined;
    let targetStatus: string | undefined;
    let targetTitle: string | undefined;
    let targetTabName: string | undefined;

    let availableNames: string[] = [];
    try {
      const snapshot = await this.getSnapshot();
      availableNames = (snapshot?.tabs ?? []).map((t) => t.label?.trim()).filter((v): v is string => Boolean(v));
      const resolved = resolvePaneInfo(explicitTarget, snapshot, fallbackPaneId);
      if (resolved) {
        targetPaneId = resolved.pane.pane_id;
        targetAgent = resolved.pane.agent ?? undefined;
        targetStatus = (resolved.pane as unknown as { agent_status?: string; status?: string }).agent_status ?? (resolved.pane as unknown as { agent_status?: string; status?: string }).status ?? undefined;
        targetTitle = resolved.title;
        targetTabName = resolved.tabLabel || undefined;
        if (!explicitTarget && fallbackPaneId && targetPaneId !== fallbackPaneId) {
          resolvedFrom = "focused_fallback";
        }
      }
    } catch {
      targetPaneId = explicitTarget ?? fallbackPaneId;
    }

    if (!targetPaneId) {
      if (explicitTarget) {
        const hint = availableNames.length > 0 ? ` Open tabs: ${availableNames.slice(0, 10).join(", ")}.` : "";
        return { ok: false, error: "pane_not_found", message: `No open session matched "${explicitTarget}".${hint}` };
      }
      return { ok: false, error: "no_active_pane", message: "No active pane to inspect." };
    }
    this.watchPane(targetPaneId);

    let latestAnswer: string | undefined;
    let recentTurns: string[] | undefined;
    let output: string | undefined;
    const requestedLines = typeof args?.lines === "number" && Number.isFinite(args.lines) ? Math.max(10, Math.min(150, args.lines)) : 30;

    // 1. Try reading recognized conversation turns (full answer up to 4000 chars on deep reads so multi-item lists don't truncate!)
    const answerLimit = requestedLines >= 60 ? 4000 : requestedLines > 30 ? 1800 : 800;
    try {
      const conv = await this.getConversationFn(targetPaneId);
      if (conv?.turns && conv.turns.length > 0) {
        latestAnswer = summarizeConversationTurns(conv.turns, answerLimit) ?? undefined;
        recentTurns = summarizeRecentConversationHistory(conv.turns, 6);
      }
    } catch {
      // Fall through to screen read
    }

    // 2. Read screen text / recent scrollback honoring requestedLines
    try {
      output = await this.readScreenTextFn(targetPaneId, requestedLines);
      const maxChars = requestedLines >= 60 ? 5000 : requestedLines > 30 ? 3000 : 1500;
      if (output && output.length > maxChars) {
        output = output.slice(-maxChars);
      }
    } catch {
      // Ignore read errors
    }

    return {
      ok: true,
      status: "done",
      paneId: targetPaneId,
      title: targetTitle,
      tabName: targetTabName,
      resolvedFrom,
      agent: targetAgent,
      agentStatus: targetStatus,
      latestAnswer,
      ...(recentTurns && recentTurns.length > 0 ? { recentTurns } : {}),
      output: output ? truncateText(output, requestedLines >= 60 ? 4500 : requestedLines > 30 ? 2200 : 1000) : undefined,
    };
  }

  async switchActivePane(args: { paneId?: string }, context: VoiceToolContext): Promise<VoiceToolResult & { title?: string }> {
    const rawTarget = typeof args?.paneId === "string" ? args.paneId.trim() : "";
    if (!rawTarget) {
      return { ok: false, error: "missing_pane_id", message: "A pane ID or session name is required to switch." };
    }
    let targetPaneId = rawTarget;
    try {
      const snapshot = await this.getSnapshot();
      const resolved = resolvePaneInfo(rawTarget, snapshot, context?.activePaneId);
      if (resolved) {
        targetPaneId = resolved.pane.pane_id;
      }
    } catch {
      // Best-effort
    }
    this.watchPane(targetPaneId);
    return { ok: true, status: "done", paneId: targetPaneId };
  }

  async sendMessageToSession(args: SendMessageToSessionArgs, context: VoiceToolContext): Promise<VoiceToolResult & { title?: string }> {
    const rawMessage = typeof args?.message === "string" ? args.message : "";
    const normalized = rawMessage.replace(/[\r\n]+$/, "").replace(/\r\n?/g, "\n");
    if (!normalized.trim()) {
      return {
        ok: false,
        error: "empty_message",
        message: "A non-empty message is required.",
      };
    }

    const explicitTarget = typeof args?.paneId === "string" && args.paneId.trim() ? args.paneId.trim() : null;
    const contextPaneId = typeof context?.activePaneId === "string" && context.activePaneId.trim() ? context.activePaneId.trim() : null;
    let targetPaneId: string | null = null;

    let targetTitle: string | undefined;
    let targetTabName: string | undefined;

    if (explicitTarget) {
      try {
        const snapshot = await this.getSnapshot();
        const resolved = resolvePaneInfo(explicitTarget, snapshot);
        if (resolved) {
          targetPaneId = resolved.pane.pane_id;
          targetTitle = resolved.title;
          targetTabName = resolved.tabLabel || undefined;
        } else if (looksLikeRawPaneId(explicitTarget) || (snapshot?.panes?.length ?? 0) === 0) {
          targetPaneId = explicitTarget;
        } else {
          const openTabs = (snapshot?.tabs ?? []).map((t) => t.label?.trim()).filter(Boolean).slice(0, 10);
          return {
            ok: false,
            error: "pane_not_found",
            message: `No open session matched "${explicitTarget}".${openTabs.length > 0 ? ` Open tabs: ${openTabs.join(", ")}.` : ""}`,
          };
        }
      } catch {
        targetPaneId = explicitTarget;
      }
    } else if (contextPaneId) {
      targetPaneId = contextPaneId;
      try {
        const snapshot = await this.getSnapshot();
        const resolved = resolvePaneInfo(contextPaneId, snapshot);
        if (resolved) {
          targetPaneId = resolved.pane.pane_id;
          targetTitle = resolved.title;
          targetTabName = resolved.tabLabel || undefined;
        }
      } catch {
        // Best-effort
      }
    } else {
      try {
        const snapshot = await this.getSnapshot();
        const panes = snapshot?.panes ?? [];
        const fallback = panes.find((pane) => pane.focused) ?? panes[0];
        targetPaneId = fallback?.pane_id ?? null;
        if (targetPaneId) {
          const resolved = resolvePaneInfo(targetPaneId, snapshot);
          targetTitle = resolved?.title;
          targetTabName = resolved?.tabLabel || undefined;
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof HerdrError ? error.code : "snapshot_failed",
          message: error instanceof Error ? error.message : "Failed to inspect active terminal panes.",
        };
      }
    }

    if (!targetPaneId) {
      return {
        ok: false,
        error: "no_active_pane",
        message: "No active terminal pane found.",
      };
    }

    const dedupeKey = normalized.trim().replace(/\s+/g, " ");
    try {
      // Snapshot the pane's current summary before sending so a quick working->idle bounce
      // doesn't re-announce the stale pre-send message as a brand-new proactive completion.
      if (this.voicePipeline) {
        const baseline = await this.extractCompletionSummary(targetPaneId, null).catch(() => null);
        if (baseline?.bodyKey) {
          this.completionBaselineByPane.set(targetPaneId, { bodyKey: baseline.bodyKey, at: Date.now() });
        }
      }
      const outcome = await this.serialize(targetPaneId, async (): Promise<{ deduplicated: boolean }> => {
        const now = Date.now();
        const prevSend = this.recentSendsByPane.get(targetPaneId!);
        if (this.sendDedupeWindowMs > 0 && prevSend && prevSend.normalizedMessage === dedupeKey && now - prevSend.at < this.sendDedupeWindowMs) {
          return { deduplicated: true };
        }

        if (args?.clearFirst) {
          await this.sendKeysFn(targetPaneId!, ["C-u"]);
          if (this.submitDelayMs > 0) await Bun.sleep(60);
        }
        if (this.submitTextFn) {
          const payload = normalized.replace(/\n/g, "\r");
          try {
            await this.submitTextFn(targetPaneId!, normalized, payload, Date.now());
          } catch (submitErr) {
            const msg = submitErr instanceof Error ? submitErr.message : String(submitErr);
            // If stray/pending text blocked submitText, fall back to clearing line and sending directly.
            if (/pending|draft|input|busy/i.test(msg)) {
              await this.sendKeysFn(targetPaneId!, ["C-u"]);
              if (this.submitDelayMs > 0) await Bun.sleep(80);
              await this.sendTextFn(targetPaneId!, normalized);
              if (this.submitDelayMs > 0) await Bun.sleep(this.submitDelayMs);
              await this.sendKeysFn(targetPaneId!, ["Enter"]);
              this.noteSubmittedFn(targetPaneId!, normalized);
            } else {
              throw submitErr;
            }
          }
        } else {
          await this.sendTextFn(targetPaneId!, normalized);
          if (this.submitDelayMs > 0) {
            await Bun.sleep(this.submitDelayMs);
          }
          await this.sendKeysFn(targetPaneId!, ["Enter"]);
          this.noteSubmittedFn(targetPaneId!, normalized);
        }

        const recordedAt = Date.now();
        this.recentSendsByPane.set(targetPaneId!, { normalizedMessage: dedupeKey, at: recordedAt });
        if (this.recentSendsByPane.size > 64) {
          for (const [k, v] of this.recentSendsByPane.entries()) {
            if (recordedAt - v.at >= this.sendDedupeWindowMs) this.recentSendsByPane.delete(k);
          }
        }
        return { deduplicated: false };
      });

      this.lastInteractedPaneId = targetPaneId;
      this.watchPane(targetPaneId);
      const humanLabel = targetTabName || targetTitle || explicitTarget || "session";
      if (outcome.deduplicated) {
        return {
          ok: true,
          status: "sent",
          deduplicated: true,
          paneId: targetPaneId,
          title: targetTitle ?? humanLabel,
          tabName: targetTabName,
          message: `Already sent that exact message to "${humanLabel}" a moment ago.`,
        };
      }
      return {
        ok: true,
        status: "sent",
        paneId: targetPaneId,
        title: targetTitle ?? humanLabel,
        tabName: targetTabName,
        message: `Sent to "${humanLabel}".`,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof HerdrError ? error.code : "send_failed",
        message: error instanceof Error ? error.message : String(error),
        paneId: targetPaneId,
      };
    }
  }

  async processPermissionRequest(
    args: ProcessPermissionRequestArgs,
    context: VoiceToolContext
  ): Promise<VoiceToolResult> {
    const rawRequestId = typeof args?.requestId === "string" ? args.requestId.trim() : "";
    if (!rawRequestId) {
      return {
        ok: false,
        error: "prompt_not_found",
        message: "Missing permission requestId.",
      };
    }
    const targetRequestId = rawRequestId;

    const resolved = await this.resolvePromptForRequest(targetRequestId, context, args?.paneId);
    if (!resolved) {
      return {
        ok: false,
        error: "prompt_not_found",
        message: targetRequestId
          ? `No active permission prompt found for requestId "${targetRequestId}".`
          : "Missing permission requestId.",
        requestId: targetRequestId,
      };
    }

    const { paneId, prompt } = resolved;
    const choice = resolvePromptOptionChoice(prompt, {
      decision: args?.decision,
      optionIndex: args?.optionIndex,
      optionLabel: args?.optionLabel,
      customText: args?.customText,
    });

    if (choice.optionIndex === null && !choice.customText) {
      return {
        ok: false,
        error: "prompt_not_found",
        message: `Permission prompt "${prompt.id}" has no selectable options.`,
        paneId,
        requestId: prompt.id,
      };
    }

    const optionIndex = choice.optionIndex ?? 0;

    try {
      const answerResult = await this.answerPromptFn({
        paneId,
        promptId: prompt.id,
        optionIndex,
        customText: choice.customText,
      });

      if (!answerResult.ok) {
        this.pendingPrompts.delete(prompt.id);
        const mappedError = answerResult.code === "prompt_changed" || answerResult.code === "pane_not_found"
          ? "prompt_not_found"
          : (answerResult.code ?? "answer_failed");
        return {
          ok: false,
          error: mappedError,
          message: answerResult.message ?? "Permission prompt could not be answered.",
          paneId,
          requestId: prompt.id,
        };
      }

      this.pendingPrompts.delete(prompt.id);
      this.watchPane(paneId);

      // Settle wait to allow agent / TUI state to update
      await Bun.sleep(150);

      // Inspect if agent transitioned to a follow-up prompt or resumed working
      let nextPrompt: InteractivePrompt | null = null;
      let agentStatus: string | undefined;
      try {
        const after = await this.readPromptFn(paneId);
        nextPrompt = after.prompt;
        agentStatus = after.status;
      } catch {
        // Best-effort
      }

      let sessionName = `Pane ${paneId}`;
      try {
        const snapshot = await this.getSnapshot();
        const paneInfo = resolvePaneInfo(paneId, snapshot);
        if (paneInfo) sessionName = paneInfo.tabLabel || paneInfo.title;
      } catch {
        // Fallback
      }

      const agent = prompt.agent || "Agent";
      const chosenLabel = prompt.options[optionIndex]?.label || (choice.customText ? `"${choice.customText}"` : "Option");

      if (nextPrompt && nextPrompt.id !== prompt.id) {
        this.pendingPrompts.set(nextPrompt.id, {
          paneId,
          prompt: nextPrompt,
          createdAt: Date.now(),
        });
        const optionsList = (nextPrompt.options ?? []).map((o, i) => `${i + 1}: ${o.label}`);
        const questionText = nextPrompt.question?.trim() || nextPrompt.title?.trim() || "next step";
        return {
          ok: true,
          status: "done",
          paneId,
          requestId: nextPrompt.id,
          optionIndex,
          optionLabel: chosenLabel,
          nextPrompt: {
            id: nextPrompt.id,
            question: questionText,
            options: optionsList,
          },
          message: `Selected ${chosenLabel}. ${agent} in "${sessionName}" now asks: "${questionText}". Options are: ${optionsList.join(", ")}. Explain this to the user and ask for their choice.`,
        };
      }

      const result: VoiceToolResult = {
        ok: true,
        status: "done",
        paneId,
        requestId: prompt.id,
        optionIndex,
        optionLabel: chosenLabel,
      };
      if (agentStatus) {
        result.agentStatus = agentStatus;
      }
      return result;
    } catch (error) {
      return {
        ok: false,
        error: error instanceof HerdrError ? error.code : "answer_failed",
        message: error instanceof Error ? error.message : String(error),
        paneId,
        requestId: prompt.id,
      };
    }
  }

  async handlePaneStatusChange(event: PaneStatusChangeEvent): Promise<void> {
    const { paneId, status, agent } = event;
    const previousStatus = event.previousStatus !== undefined
      ? event.previousStatus
      : (this.lastStatusByPane.get(paneId) ?? null);

    if (status === "ended") {
      this.lastStatusByPane.delete(paneId);
      this.lastCompletionByPane.delete(paneId);
      this.completionBaselineByPane.delete(paneId);
      this.watchedPaneIds.delete(paneId);
      this.recentSendsByPane.delete(paneId);
      this.clearPromptsForPane(paneId);
      return;
    }

    this.lastStatusByPane.set(paneId, status);

    if (status === "waiting" || status === "blocked") {
      await this.announcePermissionPrompt(paneId);
      return;
    }

    // Once the pane leaves waiting/blocked, stale prompt entries for that pane are no longer active.
    this.clearPromptsForPane(paneId);

    if (previousStatus === "working" && (status === "done" || status === "idle")) {
      if (this.proactiveCompletionScope === "watched" && !this.watchedPaneIds.has(paneId)) {
        return;
      }
      const extracted = await this.extractCompletionSummary(paneId, agent ?? null);
      if (!extracted) {
        return;
      }
      const now = Date.now();
      const baseline = this.completionBaselineByPane.get(paneId);
      if (baseline && baseline.bodyKey === extracted.bodyKey && now - baseline.at < 30_000) {
        return;
      }
      this.completionBaselineByPane.delete(paneId);
      const prev = this.lastCompletionByPane.get(paneId);
      // Deduplicate repeated identical summaries and avoid nagging the same pane within 90s.
      if (prev && (prev.summary === extracted.summary || now - prev.at < 90_000)) {
        return;
      }
      this.lastCompletionByPane.set(paneId, { summary: extracted.summary, at: now });
      const meta: ProactiveUpdateMeta = {
        paneId,
        tabName: extracted.sessionName,
        agent: agent ?? undefined,
        kind: "completion",
        truncated: extracted.truncated,
      };
      this.recordRecentUpdate({
        paneId,
        tabName: extracted.sessionName,
        agent: agent ?? undefined,
        kind: "completion",
        summary: extracted.summary,
        truncated: extracted.truncated,
      });
      await this.voicePipeline?.broadcastContextualUpdate(extracted.summary, paneId, meta);
    }
  }

  private async resolvePromptForRequest(
    requestId: string,
    context: VoiceToolContext,
    targetPaneId?: string
  ): Promise<{ paneId: string; prompt: InteractivePrompt } | null> {
    if (requestId) {
      const tracked = this.pendingPrompts.get(requestId);
      if (tracked) {
        try {
          const live = await this.readPromptFn(tracked.paneId);
          if (live.prompt && live.prompt.id === requestId) {
            return { paneId: tracked.paneId, prompt: live.prompt };
          }
          this.pendingPrompts.delete(requestId);
          return null;
        } catch {
          this.pendingPrompts.delete(requestId);
          return null;
        }
      }
    }

    const candidatePaneIds: string[] = [];
    if (targetPaneId?.trim()) {
      candidatePaneIds.push(targetPaneId.trim());
    }
    if (context?.activePaneId?.trim() && !candidatePaneIds.includes(context.activePaneId.trim())) {
      candidatePaneIds.push(context.activePaneId.trim());
    }
    try {
      const snapshot = await this.getSnapshot();
      const panes = snapshot?.panes ?? [];
      const focused = panes.find((pane) => pane.focused);
      if (focused && !candidatePaneIds.includes(focused.pane_id)) candidatePaneIds.push(focused.pane_id);
      for (const pane of panes) {
        if (!candidatePaneIds.includes(pane.pane_id) && ((pane as unknown as { agent_status?: string }).agent_status === "blocked" || (pane as unknown as { agent_status?: string }).agent_status === "waiting")) {
          candidatePaneIds.push(pane.pane_id);
        }
      }
      if (candidatePaneIds.length === 0 && panes[0]) {
        candidatePaneIds.push(panes[0].pane_id);
      }
    } catch {
      // Best-effort
    }

    for (const paneId of candidatePaneIds) {
      try {
        const read = await this.readPromptFn(paneId);
        if (read.prompt) {
          if (!requestId || read.prompt.id === requestId) {
            return { paneId, prompt: read.prompt };
          }
        }
      } catch {
        // Ignore unreadable panes when scanning candidates
      }
    }

    return null;
  }

  private async announcePermissionPrompt(paneId: string): Promise<void> {
    let prompt: InteractivePrompt | null = null;
    let agentName: string = "Agent";
    try {
      const read = await this.readPromptFn(paneId);
      prompt = read.prompt;
      if (read.agent) agentName = read.agent;
    } catch {
      return;
    }
    if (!prompt) return;

    this.pendingPrompts.set(prompt.id, {
      paneId,
      prompt,
      createdAt: Date.now(),
    });

    if (this.notifiedPromptIds.has(prompt.id)) return;
    this.notifiedPromptIds.add(prompt.id);
    if (this.notifiedPromptIds.size > 256) {
      const oldest = this.notifiedPromptIds.values().next().value;
      if (oldest !== undefined) this.notifiedPromptIds.delete(oldest);
    }

    let sessionName = `Pane ${paneId}`;
    try {
      const snapshot = await this.getSnapshot();
      const resolved = resolvePaneInfo(paneId, snapshot);
      if (resolved) {
        sessionName = resolved.tabLabel || resolved.title;
      }
    } catch {
      // Fallback
    }

    const agent = prompt.agent || agentName;
    const title = prompt.title?.trim() ?? "";
    const question = prompt.question?.trim() ?? "";
    const optionLabels = (prompt.options ?? []).map((o) => o.label.trim().toLowerCase());
    const isFallbackArrowCard =
      optionLabels.length === 4 &&
      optionLabels.includes("up") &&
      optionLabels.includes("down") &&
      optionLabels.includes("enter") &&
      optionLabels.includes("esc");

    let screenSnippet = "";
    if (isFallbackArrowCard || !question || /run this command|waiting for input/i.test(`${title} ${question}`)) {
      try {
        const screen = await this.readScreenTextFn(paneId, 20);
        screenSnippet = screen ? truncateText(screen.slice(-700), 360) : "";
      } catch {
        // Ignore screen read failures
      }
    }

    // Suppress false-positive fallback prompts triggered by AGY's normal working status bar ("esc to cancel Gemini 4 Neon").
    if (
      isFallbackArrowCard &&
      /esc to cancel|gemini\s+\d|thinking|working/i.test(`${title} ${question} ${screenSnippet}`) &&
      !/run this command|do you want|allow|approve|confirm|permission|choose|select/i.test(`${title} ${question} ${screenSnippet}`)
    ) {
      this.pendingPrompts.delete(prompt.id);
      return;
    }

    const rawDetail = title && question && title !== question
      ? `${title}: ${question}`
      : (question || title || `${agent} ${prompt.kind}`);
    const detail = truncateText(rawDetail, MAX_PROMPT_DETAIL_CHARS);
    const contextNote = screenSnippet ? ` Screen shows: "${screenSnippet}".` : "";

    let updateText: string;
    if (prompt.kind === "approval" || /run this command/i.test(detail)) {
      updateText = `Agent needs permission (requestId=${prompt.id}) in "${sessionName}": ${detail}.${contextNote} Explain what command it wants. Ask user concisely if they allow or deny.`;
    } else {
      const optionsList = (prompt.options ?? []).map((o, i) => `${i + 1}: ${o.label}`);
      const optionsText = !isFallbackArrowCard && optionsList.length > 0 ? ` Options: ${optionsList.join(", ")}.` : "";
      updateText = `In "${sessionName}", ${agent} is asking (requestId=${prompt.id}): "${detail}".${contextNote}${optionsText} Explain the question concisely and ask the user for their answer.`;
    }

    const promptMeta: ProactiveUpdateMeta = {
      paneId,
      tabName: sessionName,
      agent,
      kind: "prompt",
      truncated: false,
    };
    this.recordRecentUpdate({
      paneId,
      tabName: sessionName,
      agent,
      kind: "prompt",
      summary: updateText,
      truncated: false,
    });
    await this.voicePipeline?.broadcastContextualUpdate(updateText, paneId, promptMeta);
  }

  private async extractCompletionSummary(
    paneId: string,
    agent: string | null
  ): Promise<{ summary: string; bodyKey: string; truncated: boolean; sessionName: string } | null> {
    let sessionName = `Session`;
    try {
      const snapshot = await this.getSnapshot();
      const resolved = resolvePaneInfo(paneId, snapshot);
      if (resolved) {
        sessionName = resolved.tabLabel || resolved.title;
      }
    } catch {
      // Fallback
    }
    sessionName = truncateText(sessionName, 80);
    const agentLabel = truncateText(agent || "Agent", 24);
    const prefix = `Update from "${sessionName}" (${agentLabel}): `;
    const fullBudget = Math.max(40, MAX_COMPLETION_MESSAGE_CHARS - prefix.length);
    const truncatedBudget = Math.max(40, MAX_COMPLETION_MESSAGE_CHARS - prefix.length - TRUNCATION_MARKER.length);

    const format = (raw: { text: string; truncated: boolean }): { summary: string; bodyKey: string; truncated: boolean; sessionName: string } => {
      const bodyKey = raw.text.replace(/\s+/g, " ").trim().slice(0, 180);
      const needsTruncation = raw.truncated || raw.text.length > fullBudget;
      if (needsTruncation) {
        const body = truncateText(raw.text, truncatedBudget);
        return {
          summary: `${prefix}${body}${TRUNCATION_MARKER}`,
          bodyKey,
          truncated: true,
          sessionName,
        };
      }
      return {
        summary: `${prefix}${raw.text}`,
        bodyKey,
        truncated: false,
        sessionName,
      };
    };

    try {
      const conversation = await this.getConversationFn(paneId);
      const summary = summarizeConversationTurnsDetailed(conversation.turns, fullBudget);
      if (summary) {
        return format(summary);
      }
    } catch {
      // Fall back to sanitized visible pane text when no structured transcript is available
    }

    try {
      const screen = await this.readScreenTextFn(paneId);
      const summary = summarizeScreenTextDetailed(screen, fullBudget);
      if (summary) {
        return format(summary);
      }
    } catch {
      // Ignore screen read failures
    }

    // Suppress completion broadcast when neither a structured assistant turn nor non-chrome screen output exists.
    return null;
  }

  private clearPromptsForPane(paneId: string): void {
    for (const [id, entry] of this.pendingPrompts.entries()) {
      if (entry.paneId === paneId) {
        this.pendingPrompts.delete(id);
      }
    }
  }
}
