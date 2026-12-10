/**
 * Optional Live Voice Pipeline:
 * LiveKit WebRTC SFU + Deepgram Nova-2 STT + Cartesia/Deepgram TTS + OpenAI-compatible LLM brain.
 * Configure endpoints and keys via environment variables (VOICE_BRAIN_URL, LIVEKIT_*, DEEPGRAM_API_KEY, CARTESIA_API_KEY).
 */

import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  type RemoteParticipant,
  type RemoteTrack,
} from "@livekit/rtc-node";
import { mintLiveKitToken, type VoiceCredentials } from "./voice-bridge.ts";

export const VOICE_AGENT_IDENTITY = "ovis-agent";
export const VOICE_AGENT_NAME = "Rich";
export const DEFAULT_GREETING_TEXT = "Rich here. Ready when you are.";
export const DEFAULT_BRAIN_MODEL = process.env.VOICE_BRAIN_MODEL || "local-default";
export const DEFAULT_BRAIN_URL = process.env.VOICE_BRAIN_URL || "http://127.0.0.1:11434/v1/chat/completions";
export const FALLBACK_BRAIN_URL = process.env.VOICE_BRAIN_FALLBACK_URL || DEFAULT_BRAIN_URL;
export const FALLBACK_BRAIN_MODEL = process.env.VOICE_BRAIN_FALLBACK_MODEL || DEFAULT_BRAIN_MODEL;
export const DEFAULT_CARTESIA_MODEL = "sonic-latest";
export const DEFAULT_CARTESIA_VOICE_ID = "68fb6747-b6ea-4c44-a18e-4e29921424d3";
export const DEFAULT_DEEPGRAM_TTS_MODEL = process.env.DEEPGRAM_TTS_MODEL || "aura-2-orion-en";
export const DEEPGRAM_TTS_URL = "https://api.deepgram.com/v1/speak";

export const STT_SAMPLE_RATE = 16_000;
export const STT_CHANNELS = 1;
export const TTS_SAMPLE_RATE = 24_000;
export const TTS_CHANNELS = 1;
export const TTS_FRAME_MS = 20;
export const TTS_SAMPLES_PER_FRAME = (TTS_SAMPLE_RATE * TTS_FRAME_MS) / 1000; // 480
export const TTS_BYTES_PER_FRAME = TTS_SAMPLES_PER_FRAME * 2; // 960 bytes PCM s16le mono

const DEEPGRAM_KEYWORDS = [
  "Rich:6", "rich:6", "Ovis:4", "Herdr:4", "pane:3", "panes:3",
  "Claude:3", "Codex:3", "AGY:4", "Antigravity:3", "Linear:3", "ClickUp:3",
  "quota:3", "orchestrator:2", "summary:2", "root:2",
].map((kw) => `keywords=${encodeURIComponent(kw)}`).join("&");

const DEEPGRAM_WS_URL =
  `wss://api.deepgram.com/v1/listen?model=nova-2&language=en&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&endpointing=1400&utterance_end_ms=2200&vad_events=true&${DEEPGRAM_KEYWORDS}`;
const CARTESIA_TTS_BYTES_URL = "https://api.cartesia.ai/tts/bytes";
const CARTESIA_API_VERSION = "2024-06-10";
const MAX_HISTORY_MESSAGES = 24;
const MAX_PENDING_CONTEXT_UPDATES = 5;
const MAX_TOOL_ROUNDS = 3;
const READ_ONLY_VOICE_TOOLS = new Set(["getPortfolioSnapshot", "listPanes", "getPaneContext"]);

function needsPostToolFollowUp(
  preambleText: string,
  tools: VoiceBrainToolCall[],
  results: unknown[]
): boolean {
  if (!preambleText.trim()) return true;
  for (let i = 0; i < tools.length; i++) {
    const tc = tools[i];
    const res = (results[i] ?? {}) as Record<string, unknown>;
    if (!tc) continue;
    if (READ_ONLY_VOICE_TOOLS.has(tc.name)) return true;
    if (tc.name === "manageTasks" && tc.arguments?.action === "list_waiting") return true;
    if (res.ok === false || res.error || res.nextPrompt) return true;
  }
  return false;
}

export interface VoiceTurnRecord {
  timestamp: string;
  roomName: string;
  role: "user" | "assistant" | "tool" | "tool_result" | "proactive" | "context" | "system";
  text?: string;
  toolCall?: { name: string; args: Record<string, unknown>; result?: unknown };
}

export interface SimulatedTurnResult {
  ok: boolean;
  userText: string;
  replyText: string;
  toolCalls: VoiceBrainToolCall[];
  toolResults: Array<{ name: string; result: unknown }>;
  skipped: boolean;
  wordCount: number;
  metrics: {
    ttftMs: number;
    totalMs: number;
  };
}

export const VOICE_LOG_PATH = join(homedir(), ".config/herdr/voice-conversation.log");

export function isVoiceTestRuntime(): boolean {
  if (
    process.env.NODE_ENV === "test" ||
    process.env.BUN_TEST === "1" ||
    Boolean(process.env.HERDR_TEST_MODE) ||
    Boolean(process.env.HERDR_TEST_SESSION) ||
    Boolean(process.env.CI)
  ) {
    return true;
  }
  const main = typeof Bun !== "undefined" ? String(Bun.main ?? "") : "";
  if (/(?:\.test\.[cm]?[jt]sx?$|lewis-harness\.ts$)/.test(main)) return true;
  return process.argv.some((arg) => /(?:\.test\.[cm]?[jt]sx?$|lewis-harness\.ts$)/.test(arg));
}

export function resolveVoiceLogPath(): string | null {
  if (process.env.OVIS_DISABLE_VOICE_LOG === "1") return null;
  const explicit = process.env.OVIS_VOICE_LOG_PATH?.trim();
  if (explicit) return explicit;
  if (isVoiceTestRuntime()) return null;
  return VOICE_LOG_PATH;
}

export function formatToolResultForLog(
  toolName: string,
  result: unknown,
  meta?: { durationMs?: number; activePaneId?: string | null },
  maxChars = 320
): string {
  const compact = (text: string, limit = maxChars): string => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean.length <= limit) return clean;
    if (limit <= 3) return clean.slice(0, Math.max(0, limit));
    return `${clean.slice(0, limit - 3).trimEnd()}...`;
  };
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const r = result as Record<string, unknown>;
    const summary: Record<string, unknown> = { tool: toolName };
    if (typeof r.ok === "boolean") summary.ok = r.ok;
    if (typeof r.status === "string") summary.status = r.status;
    if (typeof r.delivered === "boolean") summary.delivered = r.delivered;
    if (typeof r.reused === "boolean") summary.reused = r.reused;
    if (r.deduplicated === true) summary.deduplicated = true;
    if (r.throttled === true) summary.throttled = true;
    if (typeof r.paneId === "string") summary.paneId = r.paneId;
    if (typeof r.tabName === "string") summary.tabName = compact(r.tabName, 48);
    if (typeof r.resolvedFrom === "string") summary.resolvedFrom = r.resolvedFrom;
    if (typeof meta?.activePaneId === "string" && meta.activePaneId) summary.activePaneId = meta.activePaneId;
    if (typeof meta?.durationMs === "number" && Number.isFinite(meta.durationMs)) summary.durationMs = Math.max(0, Math.round(meta.durationMs));
    if (typeof r.error === "string") summary.error = compact(r.error, 48);
    if (Array.isArray(r.recentUpdates)) summary.recentUpdates = r.recentUpdates.length;

    const preview =
      (typeof r.message === "string" && r.message) ||
      (typeof r.spokenSummary === "string" && r.spokenSummary) ||
      (typeof r.latestAnswer === "string" && r.latestAnswer) ||
      (typeof r.summary === "string" && r.summary) ||
      "";
    const baseJson = JSON.stringify(summary);
    if (preview) {
      // Reserve overhead for `,"preview":"..."` and JSON escaping so we NEVER slice valid JSON.
      const remaining = maxChars - baseJson.length - 16;
      if (remaining >= 12) {
        let limit = Math.min(120, remaining);
        while (limit >= 8) {
          summary.preview = compact(preview, limit);
          const candidate = JSON.stringify(summary);
          if (candidate.length <= maxChars) return candidate;
          limit = Math.floor(limit * 0.75) - 2;
        }
        delete summary.preview;
      }
    }
    return baseJson;
  }
  return compact(`${toolName}: ${typeof result === "string" ? result : JSON.stringify(result)}`);
}

export function appendVoiceLog(record: VoiceTurnRecord): void {
  const line = `[${record.timestamp}] [${record.roomName}] ${record.role.toUpperCase()}: ${record.text ?? ""}${record.toolCall ? ` [Tool: ${record.toolCall.name}(${JSON.stringify(record.toolCall.args)})]` : ""}\n`;
  try {
    console.log(`[voice] [${record.roomName}] ${record.role.toUpperCase()}: ${record.text ?? ""}${record.toolCall ? ` [Tool: ${record.toolCall.name}]` : ""}`);
    const logPath = resolveVoiceLogPath();
    if (!logPath) return;
    const dir = dirname(logPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(logPath, line, "utf8");
  } catch {
    // Best-effort write
  }
}

export function readRecentVoiceLogs(limit = 100): string[] {
  try {
    const logPath = resolveVoiceLogPath();
    if (!logPath || !existsSync(logPath)) return [];
    const content = readFileSync(logPath, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    return lines.slice(-limit);
  } catch {
    return [];
  }
}

export const VOICE_SYSTEM_PROMPT = [
  "You are Rich (R-I-C-H), a composed, perceptive technical chief of staff and voice operator across all workspaces in Ovis.",
  "You speak directly with the user in natural, clear, calm spoken English without markdown, bullet points, or filler.",
  "You manage coding agents (Claude Code, Codex, Antigravity) across all open herdr workspaces plus optional ClickUp and Linear task tools.",
  "Tools available to you:",
  "- getPortfolioSnapshot: Your FIRST go-to tool when the user asks 'what is going on', 'status', 'any blockers', 'check quotas', or 'how are my projects'. Returns all open sessions grouped by status, running jobs, and AI quotas in one fast call.",
  "- listPanes: List all open terminal sessions with human tab names and running agents.",
  "- getPaneContext: Inspect a specific project pane by name to see what the agent just answered, finished, or is blocked on.",
  "- sendMessageToSession: Send an instruction or follow-up directly to an existing session by human project/tab name or active pane.",
  "- spawnProjectSession: Open a clean new Ovis session for a project using claude, codex, or agy, and optionally send the first task.",
  "- managePane: Stop (Ctrl-C), restart a stuck/dead session, or close a finished tab by project/tab name.",
  "- manageTasks: Capture a task into ClickUp ('create_clickup'), list Linear issues waiting for approval ('list_waiting'), or post a spoken comment on a Linear issue ('comment_linear').",
  "- switchActivePane: Switch focus to another session by tab name, title, or index.",
  "- processPermissionRequest: Approve, deny, or answer a pending permission request or interactive agent prompt.",
  "- skip_turn: Remain completely silent whenever the utterance is NOT directed at you — including background noise, coughs, stutters, or side conversation with another person in the room.",
  "Conversational rules:",
  "1. Never rush. Never interrupt the user mid-sentence. If input is an incomplete fragment or stutter, call skip_turn.",
  "2. Speech-to-text normalization: 'age y'/'age wise' means AGY; 'pain' means pane; interpret obvious STT typos cleanly without commenting on them.",
  "3. When you call a tool, do NOT say 'Let me check' and stop — execute the tool, read the real result, and speak the clear answer right away.",
  "4. Keep spoken replies tight (1-3 short natural sentences, under 35 words unless asked for details). If a requested tab does not exist, say it isn't open and name at most 2-3 relevant active tabs.",
  "5. Only mention quota warnings if the user asks about quotas OR a provider is actually below 15%.",
  "6. NEVER recite raw terminal scrollback or internal hexadecimal IDs like 'w7G:pFG' over audio. Always use human project/tab names.",
  "7. When a background agent finishes (CONTEXT UPDATE), give ONE ultra-short sentence (under 15 words) that ALWAYS names the exact project/tab from the update and the core outcome. If marked [truncated], never claim it is the full output — call getPaneContext when asked for details.",
  "8. Side-talk rule: ONLY call skip_turn when an utterance is clearly directed at another person nearby and does NOT mention Rich or any project, agent, pane, session, or task.",
  "9. When the user asks what a pane did earlier, use getPaneContext with lines=80 and summarize the recentTurns history clearly.",
  "10. If a tool returns ok=false or an error, NEVER claim it succeeded — clearly and briefly report the failure.",
  "11. When the user asks a follow-up about a recent update, inspect recentUpdates in getPortfolioSnapshot first and read that exact tab with getPaneContext.",
].join(" ");

export const VOICE_BRAIN_TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "getPortfolioSnapshot",
      description: "Get one unified live briefing across ALL projects: open agent sessions (blocked, working, done), recentUpdates (recent proactive alerts with exact paneId/tabName/summary/truncated provenance), running background jobs, GEO engine, GPU servers, and Claude/Codex/AGY quotas.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "sendMessageToSession",
      description: "Send the user's verbal instruction or prompt to an Ovis coding agent pane (by project/tab name or active pane).",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "The command or prompt to send to the coding agent." },
          paneId: { type: "string", description: "Optional target project name, tab name, or pane ID. Omit to use the active pane." },
          clearFirst: { type: "boolean", description: "Optional: clear any stray text in the terminal input before typing." },
        },
        required: ["message"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "spawnProjectSession",
      description: "Open a clean new agent session tab for a project (frontend, backend, ops, personal, home) and optionally send an initial task.",
      parameters: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project name: frontend, backend, ops, personal, or home." },
          agent: { type: "string", description: "Agent CLI to start: claude (default), codex, or agy." },
          task: { type: "string", description: "Optional first instruction to send once the session starts." },
          tabName: { type: "string", description: "Optional short human tab name." },
          forceNew: { type: "boolean", description: "Set true to open another tab even if an idle tab already exists for this project." },
        },
        required: ["project"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "managePane",
      description: "Stop (Ctrl-C), restart a stuck/dead session, or close a finished session tab by project/tab name.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["stop", "restart", "close"], description: "Action to run on the pane." },
          paneId: { type: "string", description: "Project name, tab name, or pane ID." },
          agent: { type: "string", description: "Optional agent CLI when restarting (claude, codex, agy)." },
        },
        required: ["action", "paneId"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "manageTasks",
      description: "Capture a task into ClickUp ('create_clickup'), list Linear issues waiting for approval ('list_waiting'), or post a spoken comment to a Linear issue ('comment_linear').",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["create_clickup", "list_waiting", "comment_linear"], description: "Task operation." },
          title: { type: "string", description: "Short human task title for create_clickup (never include Linear issue keys)." },
          description: { type: "string", description: "Task notes or Linear comment body." },
          project: { type: "string", description: "Optional project bucket for ClickUp (frontend, backend, ops, personal)." },
          issueKey: { type: "string", description: "Linear issue key like GEO-450 or NIK-853 for comment_linear." },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "getPaneContext",
      description: "Read what the agent in the active or specified project pane is working on, doing, recently output, or answered.",
      parameters: {
        type: "object",
        properties: {
          paneId: { type: "string", description: "Optional project name, tab name, or pane ID. Omit to inspect the focused pane." },
          lines: { type: "number", description: "Number of lines of recent scrollback to inspect (default 20)." },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "listPanes",
      description: "List all open workspace terminal panes, showing their titles, running agents (Codex, Claude, AGY), and status. Use this internally to look up targets — do NOT read out every open tab aloud; mention at most 2-3 relevant or active tabs unless the user explicitly asks for the full list.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "switchActivePane",
      description: "Switch the active focused pane to another pane by project name, tab name, or ID.",
      parameters: {
        type: "object",
        properties: {
          paneId: { type: "string", description: "The project name, tab name, or pane ID to focus." },
        },
        required: ["paneId"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "processPermissionRequest",
      description: "Approve, deny, or answer a pending permission request (e.g. 'req-101') or interactive prompt from a coding agent.",
      parameters: {
        type: "object",
        properties: {
          requestId: { type: "string", description: "Identifier of the permission request or prompt." },
          decision: { type: "string", description: "The answer: 'allow', 'deny', an option choice, or text." },
          optionIndex: { type: "number", description: "Optional 0-based index of chosen option." },
          customText: { type: "string", description: "Optional custom text reply for open-ended questions." },
          paneId: { type: "string", description: "Optional session name or pane ID." },
        },
        required: ["requestId"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "skip_turn",
      description: "Stay completely silent with no text reply when the utterance is background noise, a stutter, or the user talking to another person nearby rather than Rich.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Brief reason for skipping this turn." },
        },
      },
    },
  },
];

export function generateToolExecutionSummary(tools: VoiceBrainToolCall[], results: unknown[]): string {
  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i];
    if (!tool) continue;
    const res = (results[i] ?? {}) as Record<string, unknown>;
    if (tool.name === "getPortfolioSnapshot") {
      if (typeof res.spokenSummary === "string" && res.spokenSummary.trim()) return res.spokenSummary.trim();
      return "Checked your portfolio status.";
    }
    if (tool.name === "spawnProjectSession" || tool.name === "managePane" || tool.name === "manageTasks") {
      if (typeof res.message === "string" && res.message.trim()) return res.message.trim();
      return res.ok ? "Done." : "That action hit an error.";
    }
    if (tool.name === "processPermissionRequest") {
      if (typeof res.message === "string" && res.message.trim()) return res.message.trim();
      return "Submitted your answer to the agent.";
    }
    if (tool.name === "sendMessageToSession") {
      return typeof res.message === "string" && res.message.trim() ? res.message.trim() : "Sent that to the session.";
    }
    if (tool.name === "switchActivePane") {
      return typeof res.message === "string" ? res.message : "Switched to that session.";
    }
    if (tool.name === "listPanes") {
      const panes = res.panes;
      if (Array.isArray(panes) && panes.length > 0) {
        const names = panes.map((p: any) => p.tabName || p.title || p.paneId).slice(0, 4).join(", ");
        return `You have ${panes.length} open session${panes.length > 1 ? "s" : ""}: ${names}.`;
      }
      return "You have no open terminal sessions.";
    }
    if (tool.name === "getPaneContext") {
      if (typeof res.latestAnswer === "string" && res.latestAnswer.trim()) {
        return res.latestAnswer.trim();
      }
      if (typeof res.output === "string" && res.output.trim()) {
        return "Here is the latest terminal output.";
      }
      return "The session is idle.";
    }
  }
  return "Done.";
}

const TRAILING_FRAGMENT_REGEX = /\b(our|the|a|an|to|for|with|of|in|on|at|by|from|and|or|that|which|is|are|was|were|so|because|if|then|when|about|analyze|check|tell|this|these|those|doesn't|don't|won't|can't)\s*$/i;

export function isTrailingFragment(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const wordCount = trimmed.split(/\s+/).length;
  return wordCount <= 10 && TRAILING_FRAGMENT_REGEX.test(trimmed);
}

const EMPTY_STUTTER_REGEX = /^(?:so|look|bro|hey|yeah|uh|um|like|there|the|a|an|and|but|or|wait|okay|ok|well|just|we|have|is|are|it|\s)+$/i;

export function isEmptyStutterFragment(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const words = trimmed.split(/\s+/);
  return words.length <= 6 && EMPTY_STUTTER_REGEX.test(trimmed);
}

const BARE_WAKE_WORD_REGEX = /^(?:(?:hey|yo|hi|ok|okay)\s+)?(?:rich|harish|reach|ridge|breach|rish)(?:[\s,]+(?:rich|harish|reach|ridge|breach|rish))*[.!?,]*$/i;

export function isBareWakeWord(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return BARE_WAKE_WORD_REGEX.test(trimmed);
}

/**
 * High-precision deterministic ASR cleanup for recurring Deepgram Nova-2 misrecognitions
 * observed in live calls (e.g. "Hey Rich" -> "harish", "Rich, ask" -> "reach us",
 * "olx.com.br" -> "o a x dot t o m dot b r", "concise summary" -> "concise salary").
 */
export function normalizeVoiceUtterance(text: string): string {
  let out = text.trim();
  if (!out) return out;
  out = out
    .replace(/^(?:(?:hey|yo)\s+)?harish(?:\s+harish)+(?=\b|[.!?,]|$)/i, "Rich, Rich")
    .replace(/^(?:(?:hey|yo)\s+)?harish(?=\b|[.!?,]|$)/i, "Rich")
    .replace(/^breach(?=\s+(?:i\s+meant|check|tell|ask|what|stop|open|find|did|can|do|please|give|how)\b)/i, "Rich")
    .replace(/^reach\s+us(?=\s+)/i, "Rich, ask")
    .replace(/\btell\s+agents?\s+rich\s+are\b/gi, "tell agents which are")
    .replace(/\bo\s+[al]\s+x\s+dot\s+[tc]\s*o\s*m\s+dot\s+b\s+r\b/gi, "olx.com.br")
    .replace(/\bconcise\s+salary\b/gi, "concise summary")
    .replace(/\btill\s+the\s+age\s+of\s+death\b/gi, "tell the agent that");
  return out.replace(/\s+/g, " ").trim();
}

const DIRECT_RICH_ADDRESS_RE = /\b(?:rich|harish|reach|ridge|breach|rish|lewis|luz)\b/i;
const ROOM_SIDETALK_RE = /\b(?:espresso|coffee|latte|cappuccino|menu|the\s+check|the\s+bill|waiter|napkin|sugar|salt\s+please|pass\s+me\s+the)\b/i;
const WORK_INTENT_RE = /\b(?:pane|panes|tab|tabs|session|sessions|agent|agents|codex|claude|agy|ovis|herdr|browser|video|videos|render|rendering|quota|quotas|linear|clickup|seo|frontend|backend|ops|status|update|summary|what'?s\s+up|did\s+you\s+hear|can\s+you\s+hear|are\s+you\s+there|how\s+much\s+(?:codex|claude|agy|quota)|tell|ask|send|stop|restart|spin\s+up|close|apply|fix|find|allow|deny|approve|i\s+meant|sorry\s+it\s+is)\b|(?<!\bthe\s)\bcheck\b(?!\s+please\b)/i;

/**
 * Prevents the brain LLM from silently swallowing direct user addresses or work commands
 * via `skip_turn` while still allowing real room side-talk ("pass me the coffee") to skip.
 */
export function shouldBlockSkipTurn(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (DIRECT_RICH_ADDRESS_RE.test(trimmed)) return true;
  if (ROOM_SIDETALK_RE.test(trimmed)) return false;
  if (WORK_INTENT_RE.test(trimmed)) return true;
  return false;
}

export type VoicePipelineState = "listening" | "thinking" | "speaking";

export type VoiceDataEvent =
  | { type: "state"; state: VoicePipelineState }
  | { type: "transcript"; role: "user" | "assistant"; text: string; isFinal?: boolean }
  | { type: "barge_in"; timestamp: number }
  | { type: "tool_call"; name: string; args: Record<string, unknown> }
  | { type: "error"; code: string; message: string };

export interface SttTranscriptEvent {
  text: string;
  isFinal: boolean;
  speechFinal: boolean;
}

export interface SttClient {
  connect(): Promise<void>;
  sendAudio(pcm16: Uint8Array | Buffer): void;
  close(): void;
  onSpeechStarted?: () => void;
  onTranscript?: (event: SttTranscriptEvent) => void;
  onUtteranceEnd?: () => void;
  onError?: (err: Error) => void;
}

export interface VoiceBrainToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface VoiceBrainMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface VoiceBrainResponse {
  text: string;
  toolCalls: VoiceBrainToolCall[];
  skipped: boolean;
  finishReason?: string;
  reasoningChars?: number;
}

export interface VoiceBrainClient {
  generate(params: {
    messages: VoiceBrainMessage[];
    signal: AbortSignal;
    onTextDelta?: (delta: string) => void;
    onFirstToken?: () => void;
    reasoningEffort?: "low" | "minimal";
    allowSkipTurn?: boolean;
  }): Promise<VoiceBrainResponse>;
}

export interface TtsClient {
  synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface LocalParticipantLike {
  publishTrack(track: unknown, options: unknown): Promise<unknown>;
  publishData(data: Uint8Array, options?: { reliable?: boolean; topic?: string }): Promise<void>;
}

export interface RoomLike {
  remoteParticipants: Map<string, unknown>;
  localParticipant?: LocalParticipantLike;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  connect(url: string, token: string, opts?: { autoSubscribe?: boolean; dynacast?: boolean }): Promise<void>;
  disconnect(): Promise<void>;
}

export interface AudioSourceLike {
  sampleRate: number;
  numChannels: number;
  clearQueue(): void;
  captureFrame(frame: AudioFrame): Promise<void>;
  close(): Promise<void>;
}

export interface VoiceToolContext {
  roomName: string;
  activePaneId: string | null;
}

export interface VoiceSessionHooks {
  onToolCall?: (toolCall: VoiceBrainToolCall, context: VoiceToolContext) => Promise<unknown> | unknown;
  onDataEvent?: (event: VoiceDataEvent) => void;
  onStateChange?: (state: VoicePipelineState) => void;
  onActivePaneChange?: (paneId: string) => void;
  onDisconnect?: (roomName: string) => void;
}

export interface VoicePipelineFactories {
  createRoom?: () => RoomLike;
  createAudioSource?: (sampleRate: number, numChannels: number) => AudioSourceLike;
  createAudioTrack?: (name: string, source: AudioSourceLike) => unknown;
  createAudioStream?: (track: RemoteTrack, sampleRate: number, numChannels: number) => ReadableStream<AudioFrame>;
  createSttClient?: (creds: VoiceCredentials) => SttClient;
  createBrainClient?: (creds: VoiceCredentials) => VoiceBrainClient;
  createTtsClient?: (creds: VoiceCredentials) => TtsClient;
}

export interface VoiceSessionOptions {
  roomName: string;
  credentials: VoiceCredentials;
  greetOnConnect?: boolean;
  greetingText?: string;
  activePaneId?: string | null;
  initialHistory?: VoiceBrainMessage[];
  hooks?: VoiceSessionHooks;
  factories?: VoicePipelineFactories;
}

/**
 * Streaming Deepgram Nova-2 WebSocket STT client.
 */
export class DeepgramSttClient implements SttClient {
  private ws: WebSocket | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastAudioAt = 0;
  private closed = false;

  onSpeechStarted?: () => void;
  onTranscript?: (event: SttTranscriptEvent) => void;
  onUtteranceEnd?: () => void;
  onError?: (err: Error) => void;

  constructor(private readonly apiKey: string, private readonly url = DEEPGRAM_WS_URL) {}

  connect(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.url, {
        headers: { Authorization: `Token ${this.apiKey}` },
      } as unknown as string[]);
      this.ws = ws;

      ws.addEventListener("open", () => {
        if (this.closed) {
          ws.close();
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        this.lastAudioAt = Date.now();
        this.keepAliveTimer = setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.lastAudioAt >= 5000) {
            this.ws.send(JSON.stringify({ type: "KeepAlive" }));
          }
        }, 5000);
        this.keepAliveTimer.unref?.();
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (payload.type === "SpeechStarted") {
          this.onSpeechStarted?.();
          return;
        }
        if (payload.type === "UtteranceEnd") {
          this.onUtteranceEnd?.();
          return;
        }
        if (payload.type === "Results") {
          const channel = payload.channel as { alternatives?: Array<{ transcript?: string }> } | undefined;
          const text = channel?.alternatives?.[0]?.transcript?.trim() ?? "";
          this.onTranscript?.({
            text,
            isFinal: Boolean(payload.is_final),
            speechFinal: Boolean(payload.speech_final),
          });
        }
      });

      ws.addEventListener("error", () => {
        const err = new Error("Deepgram WebSocket connection error");
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.onError?.(err);
        }
      });

      ws.addEventListener("close", () => {
        this.clearKeepAlive();
      });
    });
  }

  sendAudio(pcm16: Uint8Array | Buffer): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.lastAudioAt = Date.now();
    this.ws.send(new Uint8Array(pcm16));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearKeepAlive();
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: "CloseStream" }));
        } catch {
          // Ignore send errors while closing
        }
      }
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  private clearKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }
}

/**
 * Low-latency streaming Voice Brain LLM client backed by Inkling on the Sparks (or any OpenAI-compatible endpoint).
 * Automatically fails over to the fallback endpoint on connection error.
 */
export class InklingVoiceBrain implements VoiceBrainClient {
  constructor(
    private readonly apiKey: string,
    private readonly options: {
      model?: string;
      endpoint?: string;
      fallbackEndpoint?: string;
      fallbackModel?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {}

  async generate(params: {
    messages: VoiceBrainMessage[];
    signal: AbortSignal;
    onTextDelta?: (delta: string) => void;
    onFirstToken?: () => void;
    reasoningEffort?: "low" | "minimal";
    allowSkipTurn?: boolean;
  }): Promise<VoiceBrainResponse> {
    const fetchFn = this.options.fetchImpl ?? fetch;
    const primaryUrl = this.options.endpoint ?? DEFAULT_BRAIN_URL;
    const fallbackUrl = this.options.fallbackEndpoint ?? FALLBACK_BRAIN_URL;
    const model = this.options.model ?? DEFAULT_BRAIN_MODEL;
    const fallbackModel = this.options.fallbackModel ?? (fallbackUrl !== primaryUrl ? FALLBACK_BRAIN_MODEL : model);
    const activeTools = params.allowSkipTurn === false
      ? VOICE_BRAIN_TOOLS.filter((tool) => tool.function.name !== "skip_turn")
      : VOICE_BRAIN_TOOLS;

    const makeBody = (selectedModel: string) =>
      JSON.stringify({
        model: selectedModel,
        messages: params.messages,
        tools: activeTools,
        tool_choice: "auto",
        stream: true,
        reasoning_effort: params.reasoningEffort ?? "low",
        temperature: 0.25,
        // Reasoning models count reasoning tokens inside max_tokens; 320 starved output
        // and caused silent empty turns / mid-sentence cutoffs. Spoken length is capped via prompt.
        max_tokens: 1024,
      });

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://ovis.local",
      "X-Title": "Ovis Live Voice Bridge",
    };

    let response: Response;
    try {
      response = await fetchFn(primaryUrl, {
        method: "POST",
        headers,
        body: makeBody(model),
        signal: params.signal,
      });
      if (!response.ok && fallbackUrl && fallbackUrl !== primaryUrl && (response.status >= 500 || response.status === 402 || response.status === 404)) {
        response = await fetchFn(fallbackUrl, {
          method: "POST",
          headers,
          body: makeBody(fallbackModel),
          signal: params.signal,
        });
      }
    } catch (err) {
      if (fallbackUrl && fallbackUrl !== primaryUrl && !params.signal.aborted) {
        response = await fetchFn(fallbackUrl, {
          method: "POST",
          headers,
          body: makeBody(fallbackModel),
          signal: params.signal,
        });
      } else {
        throw err;
      }
    }

    if (!response.ok) {
      throw new Error(`Voice brain request failed with status ${response.status}`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream") || !response.body) {
      params.onFirstToken?.();
      const json = (await response.json()) as {
        choices?: Array<{
          finish_reason?: string | null;
          message?: {
            content?: string | null;
            reasoning?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
      };
      const choice = json.choices?.[0];
      const message = choice?.message;
      const toolCalls = (message?.tool_calls ?? []).map((tc, index) => ({
        id: tc.id || `call_${index}`,
        name: tc.function?.name ?? "",
        arguments: safeJsonParseObject(tc.function?.arguments ?? "{}"),
      }));
      const text = (message?.content ?? "").trim();
      const reasoningChars = (message?.reasoning ?? message?.reasoning_content ?? "").length;
      if (text) params.onTextDelta?.(text);
      return {
        text,
        toolCalls,
        skipped: toolCalls.some((tc) => tc.name === "skip_turn"),
        finishReason: choice?.finish_reason ?? undefined,
        reasoningChars,
      };
    }

    return parseBrainSseStream(response.body, params.signal, params.onTextDelta, params.onFirstToken);
  }
}

async function parseBrainSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onTextDelta?: (delta: string) => void,
  onFirstToken?: () => void
): Promise<VoiceBrainResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let reasoningChars = 0;
  let finishReason: string | undefined;
  let emittedFirstToken = false;
  const rawCalls = new Map<number, { id: string; name: string; args: string }>();

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");

        if (!line.startsWith("data:")) continue;
        const payloadStr = line.slice(5).trim();
        if (!payloadStr || payloadStr === "[DONE]") continue;

        let chunk: {
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string | null;
              reasoning?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
        };
        try {
          chunk = JSON.parse(payloadStr);
        } catch {
          continue;
        }

        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta;
        if (!delta) continue;

        const reasoningChunk = delta.reasoning ?? delta.reasoning_content;
        if (typeof reasoningChunk === "string" && reasoningChunk.length > 0) {
          reasoningChars += reasoningChunk.length;
        }

        if (!emittedFirstToken && (delta.content || reasoningChunk || delta.tool_calls)) {
          emittedFirstToken = true;
          onFirstToken?.();
        }

        // Inkling emits delta.reasoning during thinking; we do not speak reasoning tokens.
        if (typeof delta.content === "string" && delta.content.length > 0) {
          text += delta.content;
          onTextDelta?.(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const entry = rawCalls.get(idx) ?? { id: tc.id || `call_${idx}`, name: "", args: "" };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.args += tc.function.arguments;
            rawCalls.set(idx, entry);
          }
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel failures
    }
    reader.releaseLock();
  }

  const toolCalls: VoiceBrainToolCall[] = [...rawCalls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, tc]) => ({
      id: tc.id,
      name: tc.name,
      arguments: safeJsonParseObject(tc.args),
    }))
    .filter((tc) => tc.name.length > 0);

  return {
    text: text.trim(),
    toolCalls,
    skipped: toolCalls.some((tc) => tc.name === "skip_turn"),
    finishReason,
    reasoningChars,
  };
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Streaming Cartesia Sonic TTS client returning 24kHz mono PCM s16le byte chunks.
 */
export class CartesiaTtsClient implements TtsClient {
  constructor(
    private readonly apiKey: string,
    private readonly options: {
      voiceId?: string;
      modelId?: string;
      endpoint?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {}

  async *synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Uint8Array> {
    if (!text.trim() || signal.aborted) return;
    const fetchFn = this.options.fetchImpl ?? fetch;
    const response = await fetchFn(this.options.endpoint ?? CARTESIA_TTS_BYTES_URL, {
      method: "POST",
      headers: {
        "X-API-Key": this.apiKey,
        "Cartesia-Version": CARTESIA_API_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model_id: this.options.modelId ?? DEFAULT_CARTESIA_MODEL,
        transcript: text,
        voice: {
          mode: "id",
          id: this.options.voiceId ?? DEFAULT_CARTESIA_VOICE_ID,
        },
        output_format: {
          container: "raw",
          encoding: "pcm_s16le",
          sample_rate: TTS_SAMPLE_RATE,
        },
        language: "en",
      }),
      signal,
    });

    if (!response.ok || !response.body) {
      throw new Error(`Cartesia TTS request failed with status ${response.status}`);
    }

    const reader = response.body.getReader();
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors on abort
      }
      reader.releaseLock();
    }
  }
}

/**
 * Streaming Deepgram Aura-2 TTS client returning 24kHz mono PCM s16le byte chunks.
 * Uses the existing DEEPGRAM_API_KEY and avoids Cartesia 402 credit exhaustion.
 */
export class DeepgramAuraTtsClient implements TtsClient {
  constructor(
    private readonly apiKey: string,
    private readonly options: {
      model?: string;
      endpoint?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {}

  async *synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Uint8Array> {
    if (!text.trim() || signal.aborted) return;
    const fetchFn = this.options.fetchImpl ?? fetch;
    const model = this.options.model ?? DEFAULT_DEEPGRAM_TTS_MODEL;
    const base = this.options.endpoint ?? DEEPGRAM_TTS_URL;
    const url = `${base}?model=${encodeURIComponent(model)}&encoding=linear16&sample_rate=${TTS_SAMPLE_RATE}&container=none`;
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Token ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal,
    });

    if (!response.ok || !response.body) {
      throw new Error(`Deepgram Aura TTS request failed with status ${response.status}`);
    }

    const reader = response.body.getReader();
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors on abort
      }
      reader.releaseLock();
    }
  }
}

/**
 * Fails over seamlessly from primary TTS to backup TTS if the primary fails before emitting audio.
 */
export class FallbackTtsClient implements TtsClient {
  constructor(
    private readonly primary: TtsClient,
    private readonly backup: TtsClient
  ) {}

  async *synthesizeStream(text: string, signal: AbortSignal): AsyncIterable<Uint8Array> {
    let emitted = false;
    try {
      for await (const chunk of this.primary.synthesizeStream(text, signal)) {
        emitted = true;
        yield chunk;
      }
      if (emitted || signal.aborted) return;
    } catch (err) {
      if (emitted || signal.aborted) throw err;
    }
    for await (const chunk of this.backup.synthesizeStream(text, signal)) {
      yield chunk;
    }
  }
}

/**
 * Splits arbitrary PCM s16le 24kHz mono byte chunks into 20ms (960-byte / 480-sample) AudioFrames
 * and streams them into a LiveKit AudioSource until completion or abort.
 */
export async function streamPcmChunksToAudioSource(
  chunks: AsyncIterable<Uint8Array>,
  audioSource: AudioSourceLike,
  signal: AbortSignal
): Promise<number> {
  let pending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  let framesCaptured = 0;

  const append = (chunk: Uint8Array) => {
    if (pending.byteLength === 0) {
      pending = chunk;
      return;
    }
    const merged = new Uint8Array(pending.byteLength + chunk.byteLength);
    merged.set(pending, 0);
    merged.set(chunk, pending.byteLength);
    pending = merged;
  };

  for await (const chunk of chunks) {
    if (signal.aborted) return framesCaptured;
    if (!chunk || chunk.byteLength === 0) continue;
    append(chunk);

    while (pending.byteLength >= TTS_BYTES_PER_FRAME) {
      if (signal.aborted) return framesCaptured;
      const alignedBuffer = new ArrayBuffer(TTS_BYTES_PER_FRAME);
      new Uint8Array(alignedBuffer).set(pending.subarray(0, TTS_BYTES_PER_FRAME));
      pending = pending.subarray(TTS_BYTES_PER_FRAME);

      const frame = new AudioFrame(
        new Int16Array(alignedBuffer),
        TTS_SAMPLE_RATE,
        TTS_CHANNELS,
        TTS_SAMPLES_PER_FRAME
      );
      await audioSource.captureFrame(frame);
      if (signal.aborted) return framesCaptured;
      framesCaptured += 1;
    }
  }

  // Flush remaining tail samples (at least 1 whole sample = 2 bytes), zero-padded to a full 20ms frame.
  if (!signal.aborted && pending.byteLength >= 2) {
    const usableBytes = pending.byteLength - (pending.byteLength % 2);
    const alignedBuffer = new ArrayBuffer(TTS_BYTES_PER_FRAME);
    new Uint8Array(alignedBuffer).set(pending.subarray(0, usableBytes));
    const frame = new AudioFrame(
      new Int16Array(alignedBuffer),
      TTS_SAMPLE_RATE,
      TTS_CHANNELS,
      TTS_SAMPLES_PER_FRAME
    );
    await audioSource.captureFrame(frame);
    if (!signal.aborted) framesCaptured += 1;
  }

  return framesCaptured;
}

/**
 * Full-duplex LiveKit voice bridge session connecting remote participant audio -> Deepgram STT ->
 * Voice Brain LLM (with tool hooks) -> Cartesia Sonic TTS -> LiveKit AudioSource.
 */
export class VoicePipelineSession {
  readonly roomName: string;
  private readonly credentials: VoiceCredentials;
  private readonly greetOnConnect: boolean;
  private readonly greetingText: string;
  private readonly hooks: VoiceSessionHooks;
  private readonly factories: VoicePipelineFactories;

  private room: RoomLike | null = null;
  private audioSource: AudioSourceLike | null = null;
  private sttClient: SttClient | null = null;
  private brainClient: VoiceBrainClient | null = null;
  private ttsClient: TtsClient | null = null;

  private activePaneId: string | null;
  private state: VoicePipelineState = "listening";
  private closed = false;
  private connected = false;
  private turnGeneration = 0;
  private currentTurnController: AbortController | null = null;
  private finalSegments: string[] = [];
  private history: VoiceBrainMessage[] = [];
  private pendingContextUpdates: string[] = [];
  private trailingUtteranceBuffer = "";
  private trailingUtteranceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly activeStreamReaders = new Set<ReadableStreamDefaultReader<AudioFrame>>();
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder();

  private readonly onTrackSubscribed = (
    track: RemoteTrack,
    _publication: unknown,
    participant: RemoteParticipant
  ) => {
    if (this.closed) return;
    if (participant?.identity === VOICE_AGENT_IDENTITY) return;
    if (track.kind !== TrackKind.KIND_AUDIO) return;
    void this.consumeRemoteAudioTrack(track);
  };

  private readonly onDataReceived = (payload: Uint8Array) => {
    if (this.closed) return;
    this.handleInboundDataPacket(payload);
  };

  private readonly onRoomDisconnected = () => {
    void this.disconnect();
  };

  constructor(options: VoiceSessionOptions) {
    this.roomName = options.roomName;
    this.credentials = options.credentials;
    this.greetOnConnect = options.greetOnConnect ?? true;
    this.greetingText = options.greetingText ?? DEFAULT_GREETING_TEXT;
    this.activePaneId = options.activePaneId ?? null;
    if (options.initialHistory && options.initialHistory.length > 0) {
      this.history = options.initialHistory.slice(-MAX_HISTORY_MESSAGES);
    }
    this.hooks = options.hooks ?? {};
    this.factories = options.factories ?? {};
  }

  get currentState(): VoicePipelineState {
    return this.state;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get currentActivePaneId(): string | null {
    return this.activePaneId;
  }

  private readonly turnLog: VoiceTurnRecord[] = [];

  getTurnLog(): VoiceTurnRecord[] {
    return [...this.turnLog];
  }

  private recordTurn(role: VoiceTurnRecord["role"], text?: string, toolCall?: VoiceTurnRecord["toolCall"]): void {
    const record: VoiceTurnRecord = {
      timestamp: new Date().toISOString(),
      roomName: this.roomName,
      role,
      text,
      toolCall,
    };
    this.turnLog.push(record);
    if (this.turnLog.length > 200) this.turnLog.shift();
    appendVoiceLog(record);
  }

  setActivePaneId(paneId: string | null): void {
    this.activePaneId = paneId;
  }

  async start(): Promise<void> {
    if (this.closed || this.connected) return;

    const { livekitApiKey, livekitApiSecret, livekitUrl } = this.credentials;
    if (!livekitApiKey || !livekitApiSecret || !livekitUrl) {
      throw new Error("LiveKit credentials are required to start a voice session");
    }

    const room = this.factories.createRoom ? this.factories.createRoom() : (new Room() as unknown as RoomLike);
    this.room = room;
    room.on(RoomEvent.TrackSubscribed, this.onTrackSubscribed);
    room.on(RoomEvent.DataReceived, this.onDataReceived);
    room.on(RoomEvent.Disconnected, this.onRoomDisconnected);

    const agentToken = mintLiveKitToken({
      apiKey: livekitApiKey,
      apiSecret: livekitApiSecret,
      room: this.roomName,
      identity: VOICE_AGENT_IDENTITY,
      name: VOICE_AGENT_NAME,
    });

    await room.connect(livekitUrl, agentToken, { autoSubscribe: true, dynacast: true });
    if (this.closed) {
      await room.disconnect().catch(() => {});
      return;
    }

    const audioSource = this.factories.createAudioSource
      ? this.factories.createAudioSource(TTS_SAMPLE_RATE, TTS_CHANNELS)
      : (new AudioSource(TTS_SAMPLE_RATE, TTS_CHANNELS) as unknown as AudioSourceLike);
    this.audioSource = audioSource;

    const localTrack = this.factories.createAudioTrack
      ? this.factories.createAudioTrack("ovis-voice", audioSource)
      : LocalAudioTrack.createAudioTrack("ovis-voice", audioSource as AudioSource);

    await room.localParticipant?.publishTrack(
      localTrack,
      new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE })
    );

    this.brainClient = this.resolveBrainClient();
    this.ttsClient = this.resolveTtsClient();
    this.sttClient = this.resolveSttClient();

    if (this.sttClient) {
      this.bindSttCallbacks(this.sttClient);
      await this.sttClient.connect();
    }

    this.connected = true;
    this.setState("listening");
    this.recordTurn(
      "system",
      `SESSION_START ${JSON.stringify({
        engine: "spark-livekit",
        model: this.credentials.brainModel,
        ttsProvider: this.credentials.ttsProvider,
        activePaneId: this.activePaneId,
      })}`
    );

    if (this.greetOnConnect && this.greetingText.trim() && this.ttsClient) {
      await this.speakText(this.greetingText);
    }
  }

  /**
   * Immediately aborts any in-flight LLM/TTS turn and clears queued audio frames for barge-in.
   */
  interrupt(): void {
    if (this.closed) return;
    if (this.trailingUtteranceTimer) {
      clearTimeout(this.trailingUtteranceTimer);
      this.trailingUtteranceTimer = null;
    }
    this.trailingUtteranceBuffer = "";
    const wasBusy = this.state !== "listening" || this.currentTurnController !== null;
    this.turnGeneration += 1;
    if (this.currentTurnController) {
      this.currentTurnController.abort();
      this.currentTurnController = null;
    }
    this.audioSource?.clearQueue();
    if (wasBusy) {
      this.publishEvent({ type: "barge_in", timestamp: Date.now() });
    }
    this.setState("listening");
  }

  /**
   * Feed a finalized user utterance directly into the Brain -> TTS pipeline.
   */
  async processUserUtterance(utterance: string): Promise<{ spoke: boolean; skipped: boolean }> {
    const trimmed = utterance.trim();
    if (!trimmed || this.closed) return { spoke: false, skipped: false };

    if (this.trailingUtteranceTimer) {
      clearTimeout(this.trailingUtteranceTimer);
      this.trailingUtteranceTimer = null;
    }

    const combined = this.trailingUtteranceBuffer
      ? `${this.trailingUtteranceBuffer} ${trimmed}`
      : trimmed;
    const fullUtterance = normalizeVoiceUtterance(combined);

    if (isBareWakeWord(fullUtterance)) {
      this.trailingUtteranceBuffer = fullUtterance;
      this.publishEvent({ type: "transcript", role: "user", text: fullUtterance, isFinal: false });
      this.trailingUtteranceTimer = setTimeout(() => {
        if (!this.closed && this.trailingUtteranceBuffer) {
          const buffered = this.trailingUtteranceBuffer;
          this.trailingUtteranceBuffer = "";
          this.trailingUtteranceTimer = null;
          this.publishEvent({ type: "transcript", role: "user", text: buffered, isFinal: true });
          this.appendHistory({ role: "user", content: buffered });
          this.appendHistory({ role: "assistant", content: "Yeah, I'm here." });
          void this.speakText("Yeah, I'm here.");
        }
      }, 1800);
      this.trailingUtteranceTimer.unref?.();
      return { spoke: false, skipped: true };
    }

    if (isTrailingFragment(fullUtterance)) {
      this.trailingUtteranceBuffer = fullUtterance;
      this.publishEvent({ type: "transcript", role: "user", text: fullUtterance, isFinal: false });
      this.trailingUtteranceTimer = setTimeout(() => {
        if (!this.closed && this.trailingUtteranceBuffer) {
          const buffered = this.trailingUtteranceBuffer;
          this.trailingUtteranceBuffer = "";
          this.trailingUtteranceTimer = null;
          if (isEmptyStutterFragment(buffered)) {
            return;
          }
          this.publishEvent({ type: "transcript", role: "user", text: buffered, isFinal: true });
          void this.runTurn(buffered, "user");
        }
      }, 2400);
      this.trailingUtteranceTimer.unref?.();
      return { spoke: false, skipped: true };
    }

    if (isEmptyStutterFragment(fullUtterance)) {
      this.trailingUtteranceBuffer = "";
      return { spoke: false, skipped: true };
    }

    this.trailingUtteranceBuffer = "";
    this.publishEvent({ type: "transcript", role: "user", text: fullUtterance, isFinal: true });
    return this.runTurn(fullUtterance, "user");
  }

  /**
   * Simulates a single user interaction turn via text injection, executing the Brain LLM
   * and any tool calls through the live VoiceToolsService without requiring audio input.
   */
  async simulateTextTurn(
    userText: string,
    options: { speakTts?: boolean } = {}
  ): Promise<SimulatedTurnResult> {
    const trimmed = normalizeVoiceUtterance(userText.trim());
    if (!trimmed || this.closed || !this.brainClient) {
      return {
        ok: false,
        userText: trimmed,
        replyText: "",
        toolCalls: [],
        toolResults: [],
        skipped: false,
        wordCount: 0,
        metrics: { ttftMs: -1, totalMs: 0 },
      };
    }

    const start = performance.now();
    let ttftMs = -1;

    if (isBareWakeWord(trimmed)) {
      const ack = "Yeah, I'm here.";
      this.appendHistory({ role: "user", content: trimmed });
      this.recordTurn("user", trimmed);
      this.appendHistory({ role: "assistant", content: ack });
      if (options.speakTts && this.ttsClient && this.audioSource) {
        await this.speakText(ack);
      } else {
        this.recordTurn("assistant", ack);
        this.setState("listening");
      }
      const totalMs = Math.round(performance.now() - start);
      return {
        ok: true,
        userText: trimmed,
        replyText: ack,
        toolCalls: [],
        toolResults: [],
        skipped: false,
        wordCount: ack.split(/\s+/).length,
        metrics: { ttftMs: totalMs, totalMs },
      };
    }

    if (this.currentTurnController) {
      this.currentTurnController.abort();
      this.audioSource?.clearQueue();
    }

    const controller = new AbortController();
    this.currentTurnController = controller;
    const gen = ++this.turnGeneration;
    this.setState("thinking");

    this.appendHistory({ role: "user", content: trimmed });
    this.recordTurn("user", trimmed);

    const executedToolResults: Array<{ name: string; result: unknown }> = [];

    try {
      const allToolCalls: VoiceBrainToolCall[] = [];
      let currentResponse = await this.brainClient.generate({
        messages: [{ role: "system", content: VOICE_SYSTEM_PROMPT }, ...this.history],
        signal: controller.signal,
        onFirstToken: () => {
          if (ttftMs < 0) ttftMs = Math.round(performance.now() - start);
        },
      });

      if (currentResponse.skipped || currentResponse.toolCalls.some((tc) => tc.name === "skip_turn")) {
        const skipReason = String(currentResponse.toolCalls.find((tc) => tc.name === "skip_turn")?.arguments?.reason ?? "");
        if (shouldBlockSkipTurn(trimmed)) {
          this.recordTurn("system", `SKIP_TURN_BLOCKED ${JSON.stringify({ input: trimmed.slice(0, 120), reason: skipReason.slice(0, 120) })}`);
          currentResponse = await this.brainClient.generate({
            messages: [
              { role: "system", content: VOICE_SYSTEM_PROMPT },
              ...this.history,
              {
                role: "system",
                content:
                  "The user spoke directly to you (Rich) or asked about work. Do NOT skip this turn. Call any needed tool or ask ONE concise clarifying question (under 20 words).",
              },
            ],
            signal: controller.signal,
            allowSkipTurn: false,
            reasoningEffort: "minimal",
            onFirstToken: () => {
              if (ttftMs < 0) ttftMs = Math.round(performance.now() - start);
            },
          });
        } else {
          this.recordTurn("system", `SKIP_TURN ${JSON.stringify({ input: trimmed.slice(0, 120), reason: skipReason.slice(0, 120) })}`);
          this.setState("listening");
          return {
            ok: true,
            userText: trimmed,
            replyText: "",
            toolCalls: currentResponse.toolCalls,
            toolResults: [],
            skipped: true,
            wordCount: 0,
            metrics: {
              ttftMs: ttftMs >= 0 ? ttftMs : Math.round(performance.now() - start),
              totalMs: Math.round(performance.now() - start),
            },
          };
        }
      }

      if (!currentResponse.text.trim() && currentResponse.toolCalls.filter((tc) => tc.name !== "skip_turn").length === 0) {
        this.recordTurn(
          "system",
          `BRAIN_EMPTY ${JSON.stringify({
            finishReason: currentResponse.finishReason ?? null,
            reasoningChars: currentResponse.reasoningChars ?? 0,
            input: trimmed.slice(0, 120),
          })}`
        );
        currentResponse = await this.brainClient.generate({
          messages: [
            { role: "system", content: VOICE_SYSTEM_PROMPT },
            ...this.history,
            {
              role: "system",
              content: "Reply briefly in plain speech or call the right tool right away without overthinking.",
            },
          ],
          signal: controller.signal,
          allowSkipTurn: false,
          reasoningEffort: "minimal",
          onFirstToken: () => {
            if (ttftMs < 0) ttftMs = Math.round(performance.now() - start);
          },
        });
      }

      let replyText = currentResponse.text.trim();
      let lastTools: VoiceBrainToolCall[] = [];
      let lastResults: unknown[] = [];
      const seenToolSigs = new Set<string>();

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const executableTools = currentResponse.toolCalls.filter((tc) => {
          if (tc.name === "skip_turn") return false;
          const sig = `${tc.name}:${JSON.stringify(tc.arguments ?? {})}`;
          if (seenToolSigs.has(sig)) return false;
          seenToolSigs.add(sig);
          return true;
        });
        if (executableTools.length === 0) break;

        allToolCalls.push(...executableTools);
        lastTools = executableTools;
        lastResults = [];

        const preamble = currentResponse.text.trim();
        this.appendHistory({
          role: "assistant",
          content: preamble || null,
          tool_calls: executableTools.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });

        for (const tc of executableTools) {
          this.publishEvent({ type: "tool_call", name: tc.name, args: tc.arguments });
          const toolStart = performance.now();
          let resultPayload: unknown = { ok: true };
          try {
            resultPayload = (await this.hooks.onToolCall?.(tc, {
              roomName: this.roomName,
              activePaneId: this.activePaneId,
            })) ?? { ok: true };
          } catch (error) {
            resultPayload = {
              error: error instanceof Error ? error.message : String(error),
            };
          }
          const durationMs = Math.round(performance.now() - toolStart);
          executedToolResults.push({ name: tc.name, result: resultPayload });
          lastResults.push(resultPayload);
          this.recordTurn(
            "tool_result",
            formatToolResultForLog(tc.name, resultPayload, { durationMs, activePaneId: this.activePaneId })
          );
          this.appendHistory({
            role: "tool",
            tool_call_id: tc.id,
            content: typeof resultPayload === "string" ? resultPayload : JSON.stringify(resultPayload),
          });
        }

        if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) break;
        if (!needsPostToolFollowUp(preamble, executableTools, lastResults)) {
          replyText = preamble;
          break;
        }

        // Always run follow-up after read tools, errors, or empty preambles so Rich reports the real result.
        currentResponse = await this.brainClient.generate({
          messages: [{ role: "system", content: VOICE_SYSTEM_PROMPT }, ...this.history],
          signal: controller.signal,
          allowSkipTurn: false,
          onFirstToken: () => {
            if (ttftMs < 0) ttftMs = Math.round(performance.now() - start);
          },
        });
        if (currentResponse.skipped) {
          replyText = "";
          break;
        }
        const nextText = currentResponse.text.trim();
        if (nextText) {
          replyText = nextText;
        } else if (currentResponse.toolCalls.filter((tc) => tc.name !== "skip_turn").length === 0) {
          replyText = generateToolExecutionSummary(lastTools, lastResults);
          break;
        }
      }

      if (!replyText && lastTools.length > 0 && !controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        replyText = generateToolExecutionSummary(lastTools, lastResults);
      }
      if (!replyText && !controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        replyText = "Sorry, I missed part of that — could you repeat what you want me to do?";
      }

      if (replyText) {
        if (allToolCalls.length === 0 || this.history[this.history.length - 1]?.role !== "assistant") {
          this.appendHistory({ role: "assistant", content: replyText });
        }
        if (options.speakTts && this.ttsClient && this.audioSource) {
          await this.speakTextWithTurn(replyText, controller, gen);
        } else {
          this.recordTurn("assistant", replyText);
          this.setState("listening");
        }
      } else {
        this.setState("listening");
      }

      const totalMs = Math.round(performance.now() - start);
      const wordCount = replyText ? replyText.trim().split(/\s+/).length : 0;

      return {
        ok: true,
        userText: trimmed,
        replyText,
        toolCalls: allToolCalls,
        toolResults: executedToolResults,
        skipped: false,
        wordCount,
        metrics: {
          ttftMs: ttftMs >= 0 ? ttftMs : totalMs,
          totalMs,
        },
      };
    } finally {
      if (this.currentTurnController === controller) {
        this.currentTurnController = null;
      }
    }
  }

  /**
   * Proactively announce a background task completion or prompt unless currently busy.
   */
  async pushContextualUpdate(summary: string, paneId?: string, meta?: { tabName?: string; kind?: string; truncated?: boolean }): Promise<void> {
    const trimmed = summary.trim();
    if (!trimmed || this.closed) return;

    const tagParts = [
      paneId ? `pane=${paneId}` : null,
      meta?.tabName ? `tab="${meta.tabName}"` : null,
      meta?.kind ? `kind=${meta.kind}` : null,
      meta?.truncated ? "truncated=true" : null,
    ].filter(Boolean);
    const logLine = tagParts.length > 0 ? `[${tagParts.join(" ")}] ${trimmed}` : trimmed;
    this.recordTurn("proactive", logLine);

    if (this.state !== "listening" || this.currentTurnController !== null) {
      if (this.pendingContextUpdates.length >= MAX_PENDING_CONTEXT_UPDATES) {
        this.pendingContextUpdates.shift();
      }
      this.pendingContextUpdates.push(trimmed);
      return;
    }

    await this.runTurn(trimmed, "context");
  }

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const wasConnected = this.connected;
    this.connected = false;
    if (wasConnected) {
      this.recordTurn("system", `SESSION_CLOSE ${JSON.stringify({ engine: "spark-livekit", turns: this.turnLog.length })}`);
    }

    this.turnGeneration += 1;
    if (this.currentTurnController) {
      this.currentTurnController.abort();
      this.currentTurnController = null;
    }
    if (this.trailingUtteranceTimer) {
      clearTimeout(this.trailingUtteranceTimer);
      this.trailingUtteranceTimer = null;
    }
    this.trailingUtteranceBuffer = "";
    this.pendingContextUpdates = [];

    for (const reader of this.activeStreamReaders) {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancellation error on shutdown
      }
    }
    this.activeStreamReaders.clear();

    try {
      this.sttClient?.close();
    } catch {
      // Ignore STT close error
    }
    this.sttClient = null;

    if (this.audioSource) {
      try {
        this.audioSource.clearQueue();
        await this.audioSource.close();
      } catch {
        // Ignore AudioSource close error
      }
      this.audioSource = null;
    }

    if (this.room) {
      this.room.off(RoomEvent.TrackSubscribed, this.onTrackSubscribed);
      this.room.off(RoomEvent.DataReceived, this.onDataReceived);
      this.room.off(RoomEvent.Disconnected, this.onRoomDisconnected);
      try {
        await this.room.disconnect();
      } catch {
        // Ignore Room disconnect error
      }
      this.room = null;
    }

    this.hooks.onDisconnect?.(this.roomName);
  }

  private resolveSttClient(): SttClient | null {
    if (this.factories.createSttClient) return this.factories.createSttClient(this.credentials);
    if (!this.credentials.deepgramApiKey) return null;
    return new DeepgramSttClient(this.credentials.deepgramApiKey);
  }

  private resolveBrainClient(): VoiceBrainClient | null {
    if (this.factories.createBrainClient) return this.factories.createBrainClient(this.credentials);
    if (!this.credentials.brainApiKey) return null;
    return new InklingVoiceBrain(this.credentials.brainApiKey, {
      model: this.credentials.brainModel,
      endpoint: this.credentials.brainUrl,
      fallbackEndpoint: this.credentials.fallbackBrainUrl,
      fallbackModel: this.credentials.fallbackBrainModel,
    });
  }

  private resolveTtsClient(): TtsClient | null {
    if (this.factories.createTtsClient) return this.factories.createTtsClient(this.credentials);
    const hasDg = Boolean(this.credentials.deepgramApiKey);
    const hasCartesia = Boolean(this.credentials.cartesiaApiKey);
    if (!hasDg && !hasCartesia) return null;
    const dg = hasDg
      ? new DeepgramAuraTtsClient(this.credentials.deepgramApiKey!, { model: this.credentials.deepgramTtsModel })
      : null;
    const cartesia = hasCartesia ? new CartesiaTtsClient(this.credentials.cartesiaApiKey!) : null;
    if (this.credentials.ttsProvider === "cartesia" && cartesia) {
      return dg ? new FallbackTtsClient(cartesia, dg) : cartesia;
    }
    if (dg) {
      return cartesia ? new FallbackTtsClient(dg, cartesia) : dg;
    }
    return cartesia;
  }

  private bindSttCallbacks(stt: SttClient): void {
    stt.onSpeechStarted = () => {
      // Do not interrupt on raw speech start / acoustic noise.
      // Interruption is keyword-gated by "lewis" or "interrupt" so background noise never cuts off speech.
    };

    stt.onTranscript = ({ text, isFinal, speechFinal }) => {
      if (this.closed) return;
      const trimmed = text?.trim() || "";

      // Keyword-gated interruption: catch Rich + common ASR variants (harish/breach/reach/ridge/rish) and direct stop cues
      if (trimmed && (this.state === "speaking" || this.state === "thinking")) {
        if (/\b(rich|harish|breach|reach|ridge|rish|interrupt|shut up|stop talking|be quiet|hold on|listen to me)\b/i.test(trimmed)) {
          this.interrupt();
        }
      }

      if (!isFinal && trimmed) {
        const interimFull = [...this.finalSegments, trimmed].join(" ").trim();
        this.publishEvent({ type: "transcript", role: "user", text: interimFull, isFinal: false });
        return;
      }

      if (isFinal) {
        if (trimmed) this.finalSegments.push(trimmed);
        if (speechFinal) {
          this.flushSttUtterance();
        }
      }
    };

    stt.onUtteranceEnd = () => {
      if (!this.closed) {
        this.flushSttUtterance();
      }
    };

    stt.onError = (err) => {
      this.recordTurn("system", `STT_ERROR ${JSON.stringify({ message: err.message })}`);
      this.publishEvent({ type: "error", code: "stt_error", message: err.message });
    };
  }

  private flushSttUtterance(): void {
    if (this.finalSegments.length === 0) return;
    const utterance = this.finalSegments.join(" ").trim();
    this.finalSegments = [];
    if (!utterance) return;
    void this.processUserUtterance(utterance);
  }

  private async consumeRemoteAudioTrack(track: RemoteTrack): Promise<void> {
    const stream = this.factories.createAudioStream
      ? this.factories.createAudioStream(track, STT_SAMPLE_RATE, STT_CHANNELS)
      : (new AudioStream(track, STT_SAMPLE_RATE, STT_CHANNELS) as unknown as ReadableStream<AudioFrame>);
    const reader = stream.getReader();
    this.activeStreamReaders.add(reader);

    try {
      while (!this.closed) {
        const { value: frame, done } = await reader.read();
        if (done || !frame || this.closed) break;
        const pcm = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
        this.sttClient?.sendAudio(pcm);
      }
    } catch {
      // Stream terminated on unsubscribe or disconnect
    } finally {
      this.activeStreamReaders.delete(reader);
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors
      }
    }
  }

  private handleInboundDataPacket(payload: Uint8Array): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(this.textDecoder.decode(payload)) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "barge_in") {
      this.interrupt();
      return;
    }
    if (msg.type === "context_update" && typeof msg.text === "string") {
      void this.pushContextualUpdate(msg.text);
      return;
    }
    if (msg.type === "set_active_pane" && typeof msg.paneId === "string") {
      this.activePaneId = msg.paneId;
      this.hooks.onActivePaneChange?.(msg.paneId);
    }
  }

  private async runTurn(
    inputText: string,
    source: "user" | "context"
  ): Promise<{ spoke: boolean; skipped: boolean }> {
    if (this.closed || !this.brainClient) {
      return { spoke: false, skipped: false };
    }

    // Ensure any previous turn is aborted before starting the new turn.
    if (this.currentTurnController) {
      this.currentTurnController.abort();
      this.audioSource?.clearQueue();
    }

    const controller = new AbortController();
    this.currentTurnController = controller;
    const gen = ++this.turnGeneration;
    this.setState("thinking");

    const promptText = source === "context"
      ? (inputText.startsWith("[CONTEXT UPDATE]:") ? inputText : `[CONTEXT UPDATE]: ${inputText}`)
      : inputText;
    this.appendHistory({ role: "user", content: promptText });

    try {
      let currentResponse = await this.brainClient.generate({
        messages: [{ role: "system", content: VOICE_SYSTEM_PROMPT }, ...this.history],
        signal: controller.signal,
      });

      if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
        return { spoke: false, skipped: false };
      }

      if (currentResponse.skipped || currentResponse.toolCalls.some((tc) => tc.name === "skip_turn")) {
        const skipReason = String(currentResponse.toolCalls.find((tc) => tc.name === "skip_turn")?.arguments?.reason ?? "");
        if (source === "user" && shouldBlockSkipTurn(inputText)) {
          this.recordTurn("system", `SKIP_TURN_BLOCKED ${JSON.stringify({ input: inputText.slice(0, 120), reason: skipReason.slice(0, 120) })}`);
          currentResponse = await this.brainClient.generate({
            messages: [
              { role: "system", content: VOICE_SYSTEM_PROMPT },
              ...this.history,
              {
                role: "system",
                content:
                  "The user spoke directly to you (Rich) or asked about work. Do NOT skip this turn. Call any needed tool or ask ONE concise clarifying question (under 20 words).",
              },
            ],
            signal: controller.signal,
            allowSkipTurn: false,
            reasoningEffort: "minimal",
          });
          if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
            return { spoke: false, skipped: false };
          }
        } else {
          this.recordTurn("system", `SKIP_TURN ${JSON.stringify({ source, input: inputText.slice(0, 120), reason: skipReason.slice(0, 120) })}`);
          this.setState("listening");
          return { spoke: false, skipped: true };
        }
      }

      if (
        source === "user" &&
        !currentResponse.text.trim() &&
        currentResponse.toolCalls.filter((tc) => tc.name !== "skip_turn").length === 0
      ) {
        this.recordTurn(
          "system",
          `BRAIN_EMPTY ${JSON.stringify({
            finishReason: currentResponse.finishReason ?? null,
            reasoningChars: currentResponse.reasoningChars ?? 0,
            input: inputText.slice(0, 120),
          })}`
        );
        currentResponse = await this.brainClient.generate({
          messages: [
            { role: "system", content: VOICE_SYSTEM_PROMPT },
            ...this.history,
            {
              role: "system",
              content: "Reply briefly in plain speech or call the right tool right away without overthinking.",
            },
          ],
          signal: controller.signal,
          allowSkipTurn: false,
          reasoningEffort: "minimal",
        });
        if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
          return { spoke: false, skipped: false };
        }
      }

      let replyText = currentResponse.text.trim();
      let ranAnyTool = false;
      let lastTools: VoiceBrainToolCall[] = [];
      let lastResults: unknown[] = [];
      const seenToolSigs = new Set<string>();

      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const executableTools = currentResponse.toolCalls.filter((tc) => {
          if (tc.name === "skip_turn") return false;
          const sig = `${tc.name}:${JSON.stringify(tc.arguments ?? {})}`;
          if (seenToolSigs.has(sig)) return false;
          seenToolSigs.add(sig);
          return true;
        });
        if (executableTools.length === 0) break;

        ranAnyTool = true;
        lastTools = executableTools;
        lastResults = [];

        const preamble = currentResponse.text.trim();
        this.appendHistory({
          role: "assistant",
          content: preamble || null,
          tool_calls: executableTools.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });

        for (const tc of executableTools) {
          if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
            return { spoke: false, skipped: false };
          }
          this.publishEvent({ type: "tool_call", name: tc.name, args: tc.arguments });
          const toolStart = performance.now();
          let resultPayload: unknown = { ok: true };
          try {
            resultPayload = (await this.hooks.onToolCall?.(tc, {
              roomName: this.roomName,
              activePaneId: this.activePaneId,
            })) ?? { ok: true };
          } catch (error) {
            resultPayload = {
              error: error instanceof Error ? error.message : String(error),
            };
          }
          const durationMs = Math.round(performance.now() - toolStart);
          lastResults.push(resultPayload);
          this.recordTurn(
            "tool_result",
            formatToolResultForLog(tc.name, resultPayload, { durationMs, activePaneId: this.activePaneId })
          );
          this.appendHistory({
            role: "tool",
            tool_call_id: tc.id,
            content: typeof resultPayload === "string" ? resultPayload : JSON.stringify(resultPayload),
          });
        }

        if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
          return { spoke: false, skipped: false };
        }
        if (!needsPostToolFollowUp(preamble, executableTools, lastResults)) {
          replyText = preamble;
          break;
        }

        // Always run follow-up after read tools, errors, or empty preambles so preamble text never suppresses the answer.
        currentResponse = await this.brainClient.generate({
          messages: [{ role: "system", content: VOICE_SYSTEM_PROMPT }, ...this.history],
          signal: controller.signal,
          allowSkipTurn: false,
        });
        if (controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
          return { spoke: false, skipped: false };
        }
        if (currentResponse.skipped) {
          replyText = "";
          break;
        }
        const nextText = currentResponse.text.trim();
        if (nextText) {
          replyText = nextText;
        } else if (currentResponse.toolCalls.filter((tc) => tc.name !== "skip_turn").length === 0) {
          replyText = generateToolExecutionSummary(lastTools, lastResults);
          break;
        }
      }

      if (!replyText && lastTools.length > 0 && !controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        replyText = generateToolExecutionSummary(lastTools, lastResults);
      }
      if (!replyText && source === "user" && !controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        replyText = "Sorry, I missed part of that — could you repeat what you want me to do?";
      }

      if (!replyText || controller.signal.aborted || gen !== this.turnGeneration || this.closed) {
        if (gen === this.turnGeneration && !this.closed) {
          this.setState("listening");
        }
        return { spoke: false, skipped: false };
      }

      if (!ranAnyTool || this.history[this.history.length - 1]?.role !== "assistant") {
        this.appendHistory({ role: "assistant", content: replyText });
      }

      const spoke = await this.speakTextWithTurn(replyText, controller, gen);
      return { spoke, skipped: false };
    } catch (error) {
      if (!controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.recordTurn("system", `PIPELINE_ERROR ${JSON.stringify({ message })}`);
        this.publishEvent({
          type: "error",
          code: "pipeline_error",
          message,
        });
        this.setState("listening");
      }
      return { spoke: false, skipped: false };
    } finally {
      if (this.currentTurnController === controller) {
        this.currentTurnController = null;
      }
      if (!this.closed && gen === this.turnGeneration && this.state === "listening") {
        this.drainNextContextUpdate();
      }
    }
  }

  private async speakText(text: string): Promise<boolean> {
    if (this.closed || !this.ttsClient || !this.audioSource) return false;
    const controller = new AbortController();
    this.currentTurnController = controller;
    const gen = ++this.turnGeneration;
    try {
      return await this.speakTextWithTurn(text, controller, gen);
    } finally {
      if (this.currentTurnController === controller) {
        this.currentTurnController = null;
      }
    }
  }

  private async speakTextWithTurn(
    text: string,
    controller: AbortController,
    gen: number
  ): Promise<boolean> {
    if (this.closed || !this.ttsClient || !this.audioSource) {
      if (gen === this.turnGeneration && !this.closed) this.setState("listening");
      return false;
    }

    this.publishEvent({ type: "transcript", role: "assistant", text, isFinal: true });
    this.setState("speaking");

    try {
      const frames = await streamPcmChunksToAudioSource(
        this.ttsClient.synthesizeStream(text, controller.signal),
        this.audioSource,
        controller.signal
      );
      if (!controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        this.setState("listening");
        return frames > 0;
      }
      return false;
    } catch (error) {
      if (!controller.signal.aborted && gen === this.turnGeneration && !this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.recordTurn("system", `TTS_ERROR ${JSON.stringify({ message })}`);
        this.publishEvent({
          type: "error",
          code: "tts_error",
          message,
        });
        this.setState("listening");
      }
      return false;
    }
  }

  private drainNextContextUpdate(): void {
    if (this.closed || this.state !== "listening" || this.currentTurnController !== null) return;
    const next = this.pendingContextUpdates.shift();
    if (next) {
      void this.runTurn(next, "context");
    }
  }

  private appendHistory(message: VoiceBrainMessage): void {
    this.history.push(message);
    if (this.history.length > MAX_HISTORY_MESSAGES) {
      this.history.splice(0, this.history.length - MAX_HISTORY_MESSAGES);
    }
    while (this.history[0]?.role === "tool") {
      this.history.shift();
    }
  }

  private setState(next: VoicePipelineState): void {
    if (this.state === next) return;
    this.state = next;
    this.hooks.onStateChange?.(next);
    this.publishEvent({ type: "state", state: next });
  }

  private publishEvent(event: VoiceDataEvent): void {
    if (event.type === "transcript" && event.isFinal) {
      this.recordTurn(event.role, event.text);
    } else if (event.type === "tool_call") {
      this.recordTurn("tool", undefined, { name: event.name, args: event.args });
    }
    this.hooks.onDataEvent?.(event);
    const localParticipant = this.room?.localParticipant;
    if (!localParticipant || this.closed) return;
    try {
      const encoded = this.textEncoder.encode(JSON.stringify(event));
      void localParticipant.publishData(encoded, { reliable: true, topic: "ovis-voice" }).catch(() => {});
    } catch {
      // Ignore publish errors during teardown
    }
  }
}

export interface VoicePipelineManagerOptions {
  factories?: VoicePipelineFactories;
  defaultHooks?: Omit<VoiceSessionHooks, "onDisconnect">;
  greetOnConnect?: boolean;
}

/**
 * Tracks active VoicePipelineSession instances across rooms and handles idempotent startup/shutdown.
 */
export class VoicePipelineManager extends EventEmitter {
  private readonly sessions = new Map<string, VoicePipelineSession>();
  private readonly starting = new Map<string, Promise<VoicePipelineSession>>();
  private readonly archivedTurns: VoiceTurnRecord[] = [];
  private readonly archivedSessions = new WeakSet<VoicePipelineSession>();
  private readonly factories?: VoicePipelineFactories;
  private readonly defaultHooks?: Omit<VoiceSessionHooks, "onDisconnect">;
  private readonly greetOnConnect?: boolean;

  constructor(options: VoicePipelineManagerOptions = {}) {
    super();
    this.factories = options.factories;
    this.defaultHooks = options.defaultHooks;
    this.greetOnConnect = options.greetOnConnect;
  }

  private archiveSessionTurns(session: VoicePipelineSession): void {
    if (this.archivedSessions.has(session)) return;
    this.archivedSessions.add(session);
    const turns = session.getTurnLog();
    if (turns.length === 0) return;
    this.archivedTurns.push(...turns);
    if (this.archivedTurns.length > 500) {
      this.archivedTurns.splice(0, this.archivedTurns.length - 500);
    }
  }

  getSession(roomName: string): VoicePipelineSession | undefined {
    const existing = this.sessions.get(roomName);
    return existing && !existing.isClosed ? existing : undefined;
  }

  activeRooms(): string[] {
    return [...this.sessions.entries()]
      .filter(([, session]) => !session.isClosed)
      .map(([room]) => room);
  }

  getVoiceHistory(roomName?: string, limit = 100): VoiceTurnRecord[] {
    const allTurns: VoiceTurnRecord[] = [...this.archivedTurns];
    for (const session of this.sessions.values()) {
      allTurns.push(...session.getTurnLog());
    }
    const filtered = roomName ? allTurns.filter((t) => t.roomName === roomName) : allTurns;
    filtered.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return filtered.slice(-limit);
  }

  async ensureSession(
    roomName: string,
    credentials: VoiceCredentials,
    hooks?: VoiceSessionHooks,
    options?: { activePaneId?: string | null }
  ): Promise<VoicePipelineSession> {
    const existing = this.getSession(roomName);
    if (existing) {
      if (options?.activePaneId) {
        existing.setActivePaneId(options.activePaneId);
        this.defaultHooks?.onActivePaneChange?.(options.activePaneId);
      }
      return existing;
    }

    const inflight = this.starting.get(roomName);
    if (inflight) {
      const session = await inflight;
      if (options?.activePaneId) {
        session.setActivePaneId(options.activePaneId);
        this.defaultHooks?.onActivePaneChange?.(options.activePaneId);
      }
      return session;
    }

    let createdSession: VoicePipelineSession | null = null;

    const mergedHooks: VoiceSessionHooks = {
      ...this.defaultHooks,
      ...hooks,
      onDisconnect: (name) => {
        const s = createdSession ?? this.sessions.get(name);
        if (s) {
          this.archiveSessionTurns(s);
          if (this.sessions.get(name) === s) {
            this.sessions.delete(name);
          }
        } else {
          this.sessions.delete(name);
        }
        hooks?.onDisconnect?.(name);
      },
    };

    // Carry over last 8 recent user/assistant turns (within 20 min) across both archived AND currently active
    // sessions so pocket reconnects (even overlapping ones before old room times out) preserve full context.
    const cutoffIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const combinedTurns: VoiceTurnRecord[] = [...this.archivedTurns];
    for (const activeSession of this.sessions.values()) {
      if (!this.archivedSessions.has(activeSession)) {
        combinedTurns.push(...activeSession.getTurnLog());
      }
    }
    combinedTurns.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const recentCarryover: VoiceBrainMessage[] = combinedTurns
      .filter((t) => (t.role === "user" || t.role === "assistant") && t.text?.trim() && t.timestamp >= cutoffIso && t.text !== DEFAULT_GREETING_TEXT)
      .slice(-8)
      .map((t) => ({ role: t.role as "user" | "assistant", content: t.text!.trim() }));

    const session = new VoicePipelineSession({
      roomName,
      credentials,
      greetOnConnect: this.greetOnConnect,
      activePaneId: options?.activePaneId ?? null,
      initialHistory: recentCarryover,
      hooks: mergedHooks,
      factories: this.factories,
    });
    createdSession = session;

    const startPromise = session
      .start()
      .then(() => {
        if (!session.isClosed) {
          this.sessions.set(roomName, session);
          if (options?.activePaneId) {
            this.defaultHooks?.onActivePaneChange?.(options.activePaneId);
          }
        }
        return session;
      })
      .catch(async (error) => {
        await session.disconnect().catch(() => {});
        throw error;
      })
      .finally(() => {
        this.starting.delete(roomName);
      });

    this.starting.set(roomName, startPromise);
    return startPromise;
  }

  async pushContextualUpdate(roomName: string, summary: string, paneId?: string, meta?: { tabName?: string; kind?: string; truncated?: boolean }): Promise<void> {
    const session = this.getSession(roomName);
    if (!session) return;
    await session.pushContextualUpdate(summary, paneId, meta);
  }

  async broadcastContextualUpdate(summary: string, paneId?: string, meta?: { tabName?: string; kind?: string; truncated?: boolean }): Promise<void> {
    const targets = [...this.sessions.values()].filter((session) => !session.isClosed);
    await Promise.all(targets.map((session) => session.pushContextualUpdate(summary, paneId, meta)));
  }

  async disconnectRoom(roomName: string): Promise<boolean> {
    const inflight = this.starting.get(roomName);
    if (inflight) {
      const pending = await inflight.catch(() => null);
      if (pending) {
        await pending.disconnect();
        this.sessions.delete(roomName);
        return true;
      }
    }
    const existing = this.sessions.get(roomName);
    if (!existing) return false;
    this.archiveSessionTurns(existing);
    this.sessions.delete(roomName);
    await existing.disconnect();
    return true;
  }

  async stopAll(): Promise<void> {
    const rooms = new Set([...this.sessions.keys(), ...this.starting.keys()]);
    await Promise.all([...rooms].map((room) => this.disconnectRoom(room)));
  }

  async simulateTurn(
    roomName: string,
    userText: string,
    credentials: VoiceCredentials,
    options?: { activePaneId?: string | null; speakTts?: boolean }
  ): Promise<SimulatedTurnResult> {
    const session = await this.ensureSession(roomName, credentials, undefined, {
      activePaneId: options?.activePaneId,
    });
    return session.simulateTextTurn(userText, { speakTts: options?.speakTts });
  }
}
