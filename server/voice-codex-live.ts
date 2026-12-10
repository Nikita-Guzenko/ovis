import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendVoiceLog,
  formatToolResultForLog,
  VOICE_BRAIN_TOOLS,
  type VoiceBrainToolCall,
  type VoiceDataEvent,
  type VoiceToolContext,
  type VoiceTurnRecord,
} from "./voice-pipeline.ts";
import type { ProactiveUpdateMeta, VoiceContextBroadcaster } from "./voice-tools.ts";

export const CODEX_LIVE_VOICES = [
  "arbor",
  "ember",
  "cove",
  "juniper",
  "sol",
  "maple",
  "spruce",
  "breeze",
  "vale",
  "marin",
  "aube",
  "bubbie",
  "haetsal",
  "hanul",
  "himari",
  "leher",
  "miko",
  "neer",
  "porto",
  "rindo",
  "rio",
  "rivage",
  "selva",
  "sonna",
  "tinta",
  "viola",
] as const;

/** OpenAI ChatGPT Live V3 British male voice ("arbor"). */
export const DEFAULT_CODEX_LIVE_VOICE = "arbor";
export const CODEX_LIVE_AGENT_NAME = "Rich";
/**
 * Benchmarked fastest Codex model for low-latency dynamic tool delegation on ChatGPT subscription
 * (warm tool@990ms, firstTok@1736ms vs gpt-6.2-sol tool@1208ms, firstTok@2289ms).
 */
export const DEFAULT_CODEX_LIVE_MODEL = "gpt-6-luna";
export const DEFAULT_CODEX_LIVE_EFFORT = "low";
/**
 * Speculative Realtime ack-fillers ("Got it, I'll switch to the proxy", "I've passed that on")
 * caused repeated contradictions before the backing thread ran tools or evaluated policy.
 * Keep disabled by default now that `config.model_reasoning_effort="low"` is actually honored.
 */
export const DEFAULT_CODEX_LIVE_DELEGATION_ACK_FILLER = false;

const RICH_TOOL_NAMESPACE = "rich";
const MAX_SDP_LENGTH = 65_536;
const SDP_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 20_000;
const CARRYOVER_WINDOW_MS = 20 * 60 * 1000;
const CARRYOVER_MAX_TURNS = 8;
const MAX_CLIENT_EVENTS_PER_SESSION = 30;
const MAX_TRACKED_CLOSED_SESSIONS = 128;
const CLOSED_SESSION_TTL_MS = 60_000;
const FILLER_ACK_RE = /^(?:mm-?hmm|uh-?huh|mhm|okay|ok|got it|sure|yep|yeah|right|alright|угу|ага|понял|хорошо|окей|да)[.!?,\s]*$/i;

const TOOLLESS_RELAY_FEATURES: Record<string, unknown> = {
  shell_tool: false,
  unified_exec: false,
  apply_patch_freeform: false,
  apps: false,
  plugins: false,
  hooks: false,
  codex_hooks: false,
  multi_agent: false,
  js_repl: false,
  browser_use: false,
  computer_use: false,
  image_generation: false,
  memories: false,
  memory_tool: false,
  view_image: false,
  code_mode: { enabled: false, direct_only_tool_namespaces: [RICH_TOOL_NAMESPACE] },
  code_mode_host: false,
  in_app_browser: false,
  in_app_local_automation: false,
  remote_plugin: false,
  collab: false,
  multi_agent_v2: false,
  goals: false,
  tool_search: false,
  tool_suggest: false,
  search_tool: false,
  sleep_tool: false,
  web_search: false,
  standalone_web_search: false,
};

export const CODEX_LIVE_BASE_INSTRUCTIONS = [
  "You are Rich (R-I-C-H), a composed, perceptive technical chief of staff and voice operator across all workspaces in Ovis.",
  "Never say that you are ChatGPT, Codex, Lewis, or another OpenAI assistant — you are Rich.",
  "You manage coding agents (Claude Code, Codex, AGY) across all open herdr workspaces plus optional ClickUp and Linear integrations exclusively via the rich.* tools.",
  "Rules:",
  "1. Speak directly in crisp, calm spoken speech (1-3 short natural sentences, under 35 words unless asked for details). Always match the language the user speaks in their CURRENT utterance. No markdown, no bullet lists, no hex pane IDs.",
  "2. Always call the matching rich.* tool for live facts — never invent pane statuses, quotas, or task confirmations. When asked 'what is going on' or 'status', call rich.getPortfolioSnapshot first.",
  "3. When reading a detailed agent answer or earlier history, call rich.getPaneContext ONCE with lines=100 so you get the full text, then answer follow-ups directly from what you already read.",
  "4. NEVER poll rich.getPaneContext repeatedly after rich.sendMessageToSession. Confirm briefly ONLY AFTER the tool succeeds, and stop.",
  "5. Never recite long idle tab lists unless asked; if a tab does not exist, name at most 2-3 relevant active tabs.",
  "6. Only warn about quotas if asked or if a provider is below 15%.",
  "7. Interpret obvious speech-to-text typos cleanly without commenting on them.",
  "8. Strict honesty & no premature promises: NEVER say 'done' before the relevant tool returns ok=true. If a tool fails, report the exact status honestly.",
  "9. Proactive update provenance: ALWAYS name the exact project/tab when announcing any proactive update. When asked a follow-up, inspect recentUpdates from rich.getPortfolioSnapshot first.",
  "10. Cross-session & pane verification: When asked about an earlier tab, check live state via rich.getPaneContext before claiming anything completed.",
].join(" ");

const RICH_IDENTITY_VOICE_RULE =
  "You are Rich (R-I-C-H), voice chief of staff in Ovis. Keep every spoken answer tight (1-3 short natural sentences, plain speech, no markdown, no hex IDs). Always reply in the user's current language. Respond IMMEDIATELY to short 1-word commands like 'next', 'yes', 'no', 'allow', 'deny', 'stop', 'go', or 'continue'. Never claim an action succeeded before the tool returns ok=true. Always use your rich tools for live pane, quota, and task facts. Stay completely silent until the user speaks.";

export interface CodexRpcNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface CodexRpcServerRequest {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface CodexRpcClientLike {
  readonly alive: boolean;
  start(): Promise<void>;
  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  respond(id: number | string, result: unknown): void;
  respondError(id: number | string, error: { code: number; message: string }): void;
  onNotification(listener: (n: CodexRpcNotification) => void): () => void;
  onRequest(listener: (r: CodexRpcServerRequest) => void): () => void;
  onExit(listener: () => void): () => void;
  close(): void;
}

export interface CodexLiveAuthSnapshot {
  available: boolean;
  authMode: string | null;
  planType: string | null;
  binaryPath: string | null;
}

export interface CodexLiveStatus {
  agentName: string;
  available: boolean;
  ready: boolean;
  authMode: string | null;
  planType: string | null;
  model: string;
  effort: string;
  delegationAckFiller: boolean;
  defaultVoice: string;
  accountVoice: { id: string; name: string } | null;
  voices: readonly string[];
  activeSessions: string[];
}

export interface CodexLiveStartInput {
  sdp: string;
  voice?: string | null;
  model?: string | null;
  paneId?: string | null;
}

export const CODEX_LIVE_CLIENT_EVENT_KINDS = [
  "webrtc_state",
  "ice_state",
  "mic_ended",
  "mic_muted",
  "visibility_hidden",
  "visibility_visible",
  "sse_error",
  "start_failed",
  "user_hangup",
] as const;

export type CodexLiveClientTelemetryKind = (typeof CODEX_LIVE_CLIENT_EVENT_KINDS)[number];

export interface CodexLiveClientTelemetryEvent {
  kind: CodexLiveClientTelemetryKind;
  state?: string;
  detail?: string;
  visibility?: "visible" | "hidden" | "unknown";
  online?: boolean;
}

export interface CodexLiveStartResult {
  sessionId: string;
  sdp: string;
  voice: string;
  model: string;
  effort?: string | null;
  planType: string | null;
}

export type CodexLiveClientEvent =
  | VoiceDataEvent
  | { type: "connected"; sessionId: string; voice: string; model: string; planType: string | null }
  | { type: "closed"; sessionId: string; reason?: string };

export interface CodexLiveVoiceManagerOptions {
  onToolCall?: (toolCall: VoiceBrainToolCall, context: VoiceToolContext) => Promise<unknown> | unknown;
  onActivePaneChange?: (paneId: string | null) => void;
  codexHome?: string;
  codexBin?: string;
  model?: string;
  effort?: string;
  delegationAckFiller?: boolean;
  defaultVoice?: string;
  createRpcClient?: () => CodexRpcClientLike;
  sdpTimeoutMs?: number;
}

export function resolveCodexBinary(explicitBin?: string): string | null {
  const candidates = [
    explicitBin?.trim(),
    process.env.OVIS_CODEX_BIN?.trim(),
    join(homedir(), ".local/bin/codex"),
    join(homedir(), ".codex/packages/standalone/current/bin/codex"),
    "/usr/local/bin/codex",
    "/usr/bin/codex",
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function inspectCodexChatGptAuth(codexHome?: string, explicitBin?: string): CodexLiveAuthSnapshot {
  const binaryPath = resolveCodexBinary(explicitBin);
  const home = codexHome || process.env.CODEX_HOME || join(homedir(), ".codex");
  const authPath = join(home, "auth.json");
  if (!binaryPath || !existsSync(authPath)) {
    return { available: false, authMode: null, planType: null, binaryPath };
  }
  try {
    const raw = JSON.parse(readFileSync(authPath, "utf8")) as {
      auth_mode?: string;
      tokens?: { access_token?: string; refresh_token?: string };
    };
    const authMode = typeof raw.auth_mode === "string" ? raw.auth_mode : null;
    const hasTokens = Boolean(raw.tokens?.access_token || raw.tokens?.refresh_token);
    return {
      available: authMode === "chatgpt" && hasTokens,
      authMode,
      planType: null,
      binaryPath,
    };
  } catch {
    return { available: false, authMode: null, planType: null, binaryPath };
  }
}

export function buildRichDynamicTools(): Array<{
  type: "namespace";
  name: string;
  description: string;
  tools: Array<{
    type: "function";
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
}> {
  const tools = VOICE_BRAIN_TOOLS
    .filter((entry) => entry.function.name !== "skip_turn")
    .map((entry) => ({
      type: "function" as const,
      name: entry.function.name,
      description: entry.function.description,
      inputSchema: {
        ...entry.function.parameters,
        additionalProperties: false,
      },
    }));

  return [
    {
      type: "namespace",
      name: RICH_TOOL_NAMESPACE,
      description: "Ovis Rich chief-of-staff workspace tools for Herdr sessions, portfolio status, ClickUp GTD, and Linear approvals.",
      tools,
    },
  ];
}

export const buildLewisDynamicTools = buildRichDynamicTools;

function sanitizeVoice(voice: string | null | undefined, fallback: string): string {
  const cleaned = (voice ?? "").trim().toLowerCase();
  if (cleaned && (CODEX_LIVE_VOICES as readonly string[]).includes(cleaned)) {
    return cleaned;
  }
  return fallback;
}

/**
 * Persistent stdio JSON-RPC client talking to OpenAI's official local `codex app-server`.
 */
export class StdioCodexAppServerClient implements CodexRpcClientLike {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly notificationListeners = new Set<(n: CodexRpcNotification) => void>();
  private readonly requestListeners = new Set<(r: CodexRpcServerRequest) => void>();
  private readonly exitListeners = new Set<() => void>();
  private buffer = "";
  private closed = false;

  constructor(private readonly binaryPath: string, private readonly codexHome?: string) {}

  get alive(): boolean {
    return !this.closed && this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  async start(): Promise<void> {
    if (this.alive) return;
    this.closed = false;
    this.buffer = "";
    const env = { ...process.env };
    if (this.codexHome) env.CODEX_HOME = this.codexHome;

    const proc = spawn(this.binaryPath, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.proc = proc;

    proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        this.handleLine(line);
      }
    });

    proc.stderr.on("data", () => {
      // Keep stderr drained so the child process never blocks on a full pipe.
    });

    proc.once("exit", () => {
      if (this.proc === proc) {
        this.proc = null;
      }
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("codex app-server exited"));
      }
      this.pending.clear();
      for (const listener of this.exitListeners) {
        try { listener(); } catch { /* ignore */ }
      }
    });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const id = Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const errObj = msg.error as { message?: string };
        entry.reject(new Error(errObj.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      const req: CodexRpcServerRequest = {
        id: msg.id as number | string,
        method: msg.method,
        params: (msg.params && typeof msg.params === "object" ? msg.params : undefined) as Record<string, unknown> | undefined,
      };
      for (const listener of this.requestListeners) {
        try { listener(req); } catch { /* ignore */ }
      }
      return;
    }

    if (typeof msg.method === "string") {
      const notif: CodexRpcNotification = {
        method: msg.method,
        params: (msg.params && typeof msg.params === "object" ? msg.params : undefined) as Record<string, unknown> | undefined,
      };
      for (const listener of this.notificationListeners) {
        try { listener(notif); } catch { /* ignore */ }
      }
    }
  }

  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.alive || !this.proc) {
      return Promise.reject(new Error("codex app-server is not running"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`codex app-server request timed out: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        const payload = params === undefined
          ? { jsonrpc: "2.0", id, method }
          : { jsonrpc: "2.0", id, method, params };
        this.proc!.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  respond(id: number | string, result: unknown): void {
    if (!this.alive || !this.proc) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    } catch {
      // Ignore write failures during shutdown
    }
  }

  respondError(id: number | string, error: { code: number; message: string }): void {
    if (!this.alive || !this.proc) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, error })}\n`);
    } catch {
      // Ignore write failures during shutdown
    }
  }

  onNotification(listener: (n: CodexRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  onRequest(listener: (r: CodexRpcServerRequest) => void): () => void {
    this.requestListeners.add(listener);
    return () => { this.requestListeners.delete(listener); };
  }

  onExit(listener: () => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  close(): void {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("codex app-server closed"));
    }
    this.pending.clear();
    if (proc && proc.exitCode === null && !proc.killed) {
      try { proc.kill(); } catch { /* ignore */ }
    }
  }
}

interface ActiveCodexLiveSession {
  sessionId: string;
  threadId: string;
  cwd: string;
  voice: string;
  model: string;
  effectiveEffort: string | null;
  startedAt: number;
  activePaneId: string | null;
  listeners: Set<(event: CodexLiveClientEvent) => void>;
  turns: VoiceTurnRecord[];
  recentContextReads: Map<string, number[]>;
  closed: boolean;
  sdpResolve?: (sdp: string) => void;
  sdpReject?: (err: Error) => void;
}

/**
 * Manages ChatGPT subscription Live Voice (WebRTC v3) sessions via OpenAI's local `codex app-server`,
 * routing dynamic tool calls straight into Ovis's VoiceToolsService and pushing proactive pane alerts.
 */
export class CodexLiveVoiceManager implements VoiceContextBroadcaster {
  private readonly options: CodexLiveVoiceManagerOptions;
  private readonly model: string;
  private readonly effort: string;
  private readonly delegationAckFiller: boolean;
  private readonly defaultVoice: string;
  private readonly sdpTimeoutMs: number;
  private rpc: CodexRpcClientLike | null = null;
  private rpcWarmPromise: Promise<CodexRpcClientLike> | null = null;
  private rpcCleanups: Array<() => void> = [];
  private disabledMcpServers: Record<string, { enabled: false }> = {};
  private liveAuthMode: string | null = null;
  private livePlanType: string | null = null;
  private accountVoiceSelected: string | null = null;
  private accountVoiceOptions: Array<{ voice: string; name: string }> = [];
  private readonly sessions = new Map<string, ActiveCodexLiveSession>();
  private readonly threadToSession = new Map<string, ActiveCodexLiveSession>();
  private readonly archivedTurns: VoiceTurnRecord[] = [];
  private readonly archivedSessionIds = new Set<string>();
  private readonly recentClosedSessions = new Map<string, number>();
  private readonly clientEventCounts = new Map<string, number>();

  constructor(options: CodexLiveVoiceManagerOptions = {}) {
    this.options = options;
    this.model = options.model?.trim() || process.env.OVIS_CODEX_LIVE_MODEL?.trim() || DEFAULT_CODEX_LIVE_MODEL;
    this.effort = options.effort?.trim() || process.env.OVIS_CODEX_LIVE_EFFORT?.trim() || DEFAULT_CODEX_LIVE_EFFORT;
    this.delegationAckFiller = options.delegationAckFiller
      ?? (process.env.OVIS_CODEX_LIVE_ACK_FILLER === "1"
        ? true
        : process.env.OVIS_CODEX_LIVE_ACK_FILLER === "0"
          ? false
          : DEFAULT_CODEX_LIVE_DELEGATION_ACK_FILLER);
    this.defaultVoice = sanitizeVoice(options.defaultVoice ?? process.env.OVIS_CODEX_LIVE_VOICE, DEFAULT_CODEX_LIVE_VOICE);
    this.sdpTimeoutMs = options.sdpTimeoutMs ?? SDP_TIMEOUT_MS;
  }

  getStatus(): CodexLiveStatus {
    const diskAuth = this.options.createRpcClient
      ? { available: true, authMode: this.liveAuthMode ?? "chatgpt", planType: this.livePlanType, binaryPath: "mock" }
      : inspectCodexChatGptAuth(this.options.codexHome, this.options.codexBin);
    const authMode = this.liveAuthMode ?? diskAuth.authMode;
    const planType = this.livePlanType ?? diskAuth.planType;
    const available = this.options.createRpcClient ? true : diskAuth.available;

    const matchedVoice = this.accountVoiceSelected
      ? this.accountVoiceOptions.find((v) => v.voice === this.accountVoiceSelected)
      : undefined;

    return {
      agentName: CODEX_LIVE_AGENT_NAME,
      available,
      ready: Boolean(available && this.rpc?.alive),
      authMode,
      planType,
      model: this.model,
      effort: this.effort,
      delegationAckFiller: this.delegationAckFiller,
      defaultVoice: this.defaultVoice,
      accountVoice: this.accountVoiceSelected
        ? { id: this.accountVoiceSelected, name: matchedVoice?.name ?? this.accountVoiceSelected }
        : null,
      voices: CODEX_LIVE_VOICES,
      activeSessions: [...this.sessions.keys()],
    };
  }

  activeSessions(): string[] {
    return [...this.sessions.keys()];
  }

  getVoiceHistory(sessionId?: string, limit = 100): VoiceTurnRecord[] {
    const all: VoiceTurnRecord[] = [...this.archivedTurns];
    for (const s of this.sessions.values()) {
      if (!this.archivedSessionIds.has(s.sessionId)) {
        all.push(...s.turns);
      }
    }
    const filtered = sessionId ? all.filter((t) => t.roomName === sessionId) : all;
    filtered.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return filtered.slice(-limit);
  }

  /**
   * Prewarms the persistent `codex app-server` child so the very first phone call connects in <1s.
   */
  async prewarm(): Promise<void> {
    const status = this.getStatus();
    if (!status.available) return;
    await this.ensureWarmRpc();
  }

  private async ensureWarmRpc(): Promise<CodexRpcClientLike> {
    if (this.rpc?.alive) return this.rpc;
    if (this.rpcWarmPromise) return this.rpcWarmPromise;

    const warmPromise = (async () => {
      let client: CodexRpcClientLike;
      if (this.options.createRpcClient) {
        client = this.options.createRpcClient();
      } else {
        const auth = inspectCodexChatGptAuth(this.options.codexHome, this.options.codexBin);
        if (!auth.binaryPath) {
          throw new Error("Codex CLI binary not found on this host.");
        }
        if (!auth.available) {
          throw new Error("Codex ChatGPT sign-in not configured. Run `codex login` with your ChatGPT subscription.");
        }
        client = new StdioCodexAppServerClient(auth.binaryPath, this.options.codexHome);
      }

      let accountReadyResolve!: () => void;
      const accountReady = new Promise<void>((resolve) => {
        accountReadyResolve = resolve;
      });

      this.rpcCleanups.forEach((fn) => fn());
      this.rpcCleanups = [
        client.onNotification((notif) => {
          if (notif.method === "account/updated") {
            const p = notif.params ?? {};
            if (typeof p.authMode === "string") this.liveAuthMode = p.authMode;
            if (typeof p.planType === "string") this.livePlanType = p.planType;
            accountReadyResolve();
            return;
          }
          this.handleRpcNotification(notif);
        }),
        client.onRequest((req) => {
          void this.handleRpcRequest(client, req);
        }),
        client.onExit(() => {
          if (this.rpc === client) {
            this.rpc = null;
          }
          for (const session of [...this.sessions.values()]) {
            this.finalizeSession(session, "Codex Live voice bridge disconnected.");
          }
        }),
      ];

      await client.start();
      await client.request("initialize", {
        clientInfo: { name: "ovis-rich", title: "Ovis Rich Live Voice", version: "1.0.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });

      // Wait briefly for ChatGPT workspace routing readiness so first WebRTC start never races auth init.
      await Promise.race([accountReady, Bun.sleep(1500)]);

      try {
        const cfg = await client.request<{ config?: { mcp_servers?: Record<string, unknown> } }>("config/read", {
          includeLayers: false,
        });
        const names = Object.keys(cfg?.config?.mcp_servers ?? {});
        this.disabledMcpServers = Object.fromEntries(names.map((name) => [name, { enabled: false as const }]));
      } catch {
        this.disabledMcpServers = {};
      }

      // Sync ChatGPT account voice settings (V3 reads voice from account/voiceSettings, NOT thread/realtime/start).
      await this.syncAccountVoice(client, this.defaultVoice);

      this.rpc = client;
      return client;
    })().finally(() => {
      this.rpcWarmPromise = null;
    });

    this.rpcWarmPromise = warmPromise;
    return warmPromise;
  }

  private buildCarryoverItems(): Array<{ role: "user" | "assistant"; text: string }> {
    const cutoffIso = new Date(Date.now() - CARRYOVER_WINDOW_MS).toISOString();
    const combined: VoiceTurnRecord[] = [...this.archivedTurns];
    for (const active of this.sessions.values()) {
      if (!this.archivedSessionIds.has(active.sessionId)) {
        combined.push(...active.turns);
      }
    }
    combined.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const recent = combined.filter(
      (t) =>
        t.timestamp >= cutoffIso &&
        ((t.role === "user" || t.role === "assistant") && Boolean(t.text?.trim()) || t.role === "tool")
    );
    const conversational = recent.filter((t) => t.role === "user" || t.role === "assistant");
    if (conversational.length === 0) return [];

    // Check whether the final user turn had any tool execution or substantive assistant reply after it.
    let lastUserIdx = -1;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (recent[i]!.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    let interruptedTrailingUser: VoiceTurnRecord | null = null;
    if (lastUserIdx !== -1) {
      const lastUser = recent[lastUserIdx]!;
      const lastUserMs = Date.parse(lastUser.timestamp);
      const afterLastUser = recent.slice(lastUserIdx + 1);
      // Account for async STT completion where TOOL can be logged up to 4s before USER transcript/done,
      // stopping at any earlier USER/ASSISTANT turn so an older turn's tool never masks a cut-off command.
      let hadImmediatePriorTool = false;
      for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
        const prev = recent[i]!;
        if (prev.role === "user" || prev.role === "assistant") break;
        if (prev.role === "tool") {
          const toolMs = Date.parse(prev.timestamp);
          if (Number.isFinite(toolMs) && Number.isFinite(lastUserMs) && lastUserMs - toolMs >= 0 && lastUserMs - toolMs <= 4_000) {
            hadImmediatePriorTool = true;
            break;
          }
        }
      }
      const hadToolForLastUser = afterLastUser.some((t) => t.role === "tool") || hadImmediatePriorTool;
      const hadSubstantiveReply = afterLastUser.some(
        (t) => t.role === "assistant" && t.text?.trim() && !FILLER_ACK_RE.test(t.text.trim())
      );
      if (!hadToolForLastUser && !hadSubstantiveReply) {
        interruptedTrailingUser = lastUser;
      }
    }

    const trimLine = (text: string, max = 140): string => {
      const clean = text.replace(/\s+/g, " ").trim();
      return clean.length <= max ? clean : `${clean.slice(0, max - 3).trimEnd()}...`;
    };

    const lines: string[] = [];
    const windowTurns = conversational
      .filter((t) => t !== interruptedTrailingUser)
      .slice(-CARRYOVER_MAX_TURNS);
    for (const turn of windowTurns) {
      const speaker = turn.role === "user" ? "User" : "Rich";
      lines.push(`${speaker}: ${trimLine(turn.text!)}`);
    }
    if (interruptedTrailingUser?.text) {
      lines.push(
        `[Interrupted before disconnect — NOT executed]: ${trimLine(interruptedTrailingUser.text)}`
      );
    }
    if (lines.length === 0) return [];

    // Single assistant-role digest so initialItems NEVER ends on a user turn (which triggers
    // unprompted startup speech) and NEVER locks the new session into a prior non-English language.
    return [
      {
        role: "assistant",
        text: [
          "Prior session summary (reference only — stay silent until the user speaks, match the user's current spoken language, and verify with tools before claiming anything completed):",
          ...lines,
        ].join(" | "),
      },
    ];
  }

  /**
   * Resolves a voice label (e.g. "arbor") or internal voice ID (e.g. "fathom") against
   * ChatGPT's account/voiceSettings and updates the account voice if needed.
   */
  private async syncAccountVoice(client: CodexRpcClientLike, desiredVoice: string): Promise<string> {
    const wanted = desiredVoice.trim().toLowerCase();
    try {
      if (this.accountVoiceOptions.length === 0 || !this.accountVoiceSelected) {
        const res = await client.request<{ selected?: string; voices?: Array<{ voice: string; name: string }> }>(
          "account/voiceSettings/read"
        );
        if (typeof res?.selected === "string") this.accountVoiceSelected = res.selected;
        if (Array.isArray(res?.voices)) this.accountVoiceOptions = res.voices;
      }

      const match = this.accountVoiceOptions.find(
        (opt) => opt.voice.toLowerCase() === wanted || opt.name.toLowerCase() === wanted
      );
      const targetId = match?.voice ?? (wanted === "arbor" ? "fathom" : wanted);
      if (targetId && this.accountVoiceSelected !== targetId) {
        await client.request("account/voiceSettings/write", { voice: targetId });
        this.accountVoiceSelected = targetId;
      }
      return match?.name.toLowerCase() ?? wanted;
    } catch {
      return wanted;
    }
  }

  async startSession(input: CodexLiveStartInput): Promise<CodexLiveStartResult> {
    const trimmedSdp = (input.sdp ?? "").trim();
    if (!trimmedSdp || !trimmedSdp.includes("v=0")) {
      throw new Error("Valid WebRTC SDP offer is required.");
    }
    // RFC 4566 / Pion WebRTC requires CRLF line endings and a trailing CRLF.
    const sdp = `${trimmedSdp.replace(/\r?\n/g, "\r\n")}\r\n`;
    if (sdp.length > MAX_SDP_LENGTH) {
      throw new Error("WebRTC SDP offer exceeds maximum allowed length.");
    }

    const rpc = await this.ensureWarmRpc();
    const voice = sanitizeVoice(input.voice, this.defaultVoice);
    await this.syncAccountVoice(rpc, voice);
    const model = input.model?.trim() || this.model;
    const sessionId = `codex-live-${randomBytes(4).toString("hex")}`;
    const cwd = mkdtempSync(join(tmpdir(), "ovis-codex-live-"));
    const carryover = this.buildCarryoverItems();

    let threadId = "";
    let effectiveEffort: string | null = null;
    try {
      const threadRes = await rpc.request<{ thread?: { id?: string }; reasoningEffort?: string | null }>("thread/start", {
        cwd,
        model,
        ephemeral: true,
        persistSession: false,
        sandbox: "read-only",
        approvalPolicy: "never",
        baseInstructions: CODEX_LIVE_BASE_INSTRUCTIONS,
        dynamicTools: buildRichDynamicTools(),
        config: {
          model_reasoning_effort: this.effort,
          web_search: "disabled",
          mcp_servers: this.disabledMcpServers,
          agents: { enabled: false },
          "skills.include_instructions": false,
          include_permissions_instructions: false,
          include_environment_context: false,
          include_collaboration_mode_instructions: false,
          "tools.update_plan.enabled": false,
          "tools.experimental_request_user_input.enabled": false,
          features: TOOLLESS_RELAY_FEATURES,
        },
      });
      threadId = String(threadRes?.thread?.id ?? "").trim();
      effectiveEffort = typeof threadRes?.reasoningEffort === "string" ? threadRes.reasoningEffort : null;
      if (!threadId) {
        throw new Error("Codex app-server did not return a thread ID.");
      }
    } catch (err) {
      rmSync(cwd, { recursive: true, force: true });
      throw err;
    }

    const session: ActiveCodexLiveSession = {
      sessionId,
      threadId,
      cwd,
      voice,
      model,
      effectiveEffort,
      startedAt: Date.now(),
      activePaneId: input.paneId?.trim() || null,
      listeners: new Set(),
      turns: [],
      recentContextReads: new Map(),
      closed: false,
    };

    const sdpAnswerPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for OpenAI WebRTC SDP answer."));
      }, this.sdpTimeoutMs);
      session.sdpResolve = (answer) => {
        clearTimeout(timer);
        session.sdpResolve = undefined;
        session.sdpReject = undefined;
        resolve(answer);
      };
      session.sdpReject = (err) => {
        clearTimeout(timer);
        session.sdpResolve = undefined;
        session.sdpReject = undefined;
        reject(err);
      };
    });

    this.sessions.set(sessionId, session);
    this.threadToSession.set(threadId, session);
    if (session.activePaneId) {
      this.options.onActivePaneChange?.(session.activePaneId);
    }

    try {
      await rpc.request("thread/realtime/start", {
        threadId,
        outputModality: "audio",
        transport: { type: "webrtc", sdp },
        version: "v3",
        includeStartupContext: false,
        delegationAckFiller: this.delegationAckFiller,
        ...(carryover.length > 0 ? { initialItems: carryover } : {}),
      });

      const answerSdp = await sdpAnswerPromise;

      this.recordTurn(
        session,
        "system",
        `SESSION_START ${JSON.stringify({
          threadId,
          model,
          requestedEffort: this.effort,
          effectiveEffort,
          voice,
          activePaneId: session.activePaneId,
          delegationAckFiller: this.delegationAckFiller,
          carryoverCount: carryover.length,
        })}`
      );

      // Pin Rich persona in the live V3 voice session without triggering a spoken reply.
      void rpc.request("thread/realtime/appendText", {
        threadId,
        role: "developer",
        text: RICH_IDENTITY_VOICE_RULE,
      }).catch(() => {});

      this.emitToSession(session, {
        type: "connected",
        sessionId,
        voice,
        model,
        planType: this.livePlanType,
      });

      return {
        sessionId,
        sdp: answerSdp,
        voice,
        model,
        effort: effectiveEffort ?? this.effort,
        planType: this.livePlanType,
      };
    } catch (err) {
      await this.stopSession(sessionId).catch(() => {});
      throw err;
    }
  }

  setActivePane(sessionId: string, paneId: string | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return false;
    session.activePaneId = paneId?.trim() || null;
    this.recordTurn(session, "system", `ACTIVE_PANE ${JSON.stringify({ paneId: session.activePaneId })}`);
    if (session.activePaneId) {
      this.options.onActivePaneChange?.(session.activePaneId);
    }
    return true;
  }

  private pruneClosedSessions(now = Date.now()): void {
    for (const [closedSid, closedAt] of this.recentClosedSessions.entries()) {
      if (now - closedAt > CLOSED_SESSION_TTL_MS) {
        this.recentClosedSessions.delete(closedSid);
        this.clientEventCounts.delete(closedSid);
      }
    }
    while (this.recentClosedSessions.size > MAX_TRACKED_CLOSED_SESSIONS) {
      const oldest = this.recentClosedSessions.keys().next().value;
      if (!oldest) break;
      this.recentClosedSessions.delete(oldest);
      this.clientEventCounts.delete(oldest);
    }
  }

  recordClientEvent(sessionId: string, event: CodexLiveClientTelemetryEvent): "ok" | "not_found" | "rate_limited" {
    const sid = sessionId.trim();
    if (!sid) return "not_found";
    const now = Date.now();
    this.pruneClosedSessions(now);
    const active = this.sessions.get(sid);
    const recentlyClosed = this.recentClosedSessions.has(sid);
    if (!active && !recentlyClosed) return "not_found";

    const count = this.clientEventCounts.get(sid) ?? 0;
    if (count >= MAX_CLIENT_EVENTS_PER_SESSION) return "rate_limited";
    this.clientEventCounts.set(sid, count + 1);

    const payload: Record<string, unknown> = { kind: event.kind };
    if (event.state) payload.state = event.state.slice(0, 48);
    if (event.detail) payload.detail = event.detail.replace(/\s+/g, " ").trim().slice(0, 160);
    if (event.visibility) payload.visibility = event.visibility;
    if (typeof event.online === "boolean") payload.online = event.online;
    const lineText = `CLIENT_EVENT ${JSON.stringify(payload)}`;

    if (active && !active.closed) {
      this.recordTurn(active, "system", lineText);
    } else {
      appendVoiceLog({
        timestamp: new Date(now).toISOString(),
        roomName: sid,
        role: "system",
        text: lineText,
      });
    }
    return "ok";
  }

  subscribeEvents(sessionId: string, listener: (event: CodexLiveClientEvent) => void): (() => void) | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return null;
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  async stopSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const rpc = this.rpc;
    const threadId = session.threadId;
    this.finalizeSession(session);
    if (rpc?.alive && threadId) {
      await rpc.request("thread/realtime/stop", { threadId }, 5000).catch(() => {});
    }
    return true;
  }

  async stopAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.stopSession(id)));
    this.rpcCleanups.forEach((fn) => fn());
    this.rpcCleanups = [];
    if (this.rpc) {
      this.rpc.close();
      this.rpc = null;
    }
  }

  async broadcastContextualUpdate(summary: string, paneId?: string, meta?: ProactiveUpdateMeta): Promise<void> {
    const trimmed = summary.trim();
    if (!trimmed || this.sessions.size === 0 || !this.rpc?.alive) return;

    const rpc = this.rpc;
    const active = [...this.sessions.values()].filter((s) => !s.closed);
    const tagParts = [
      paneId ? `pane=${paneId}` : null,
      meta?.tabName ? `tab="${meta.tabName}"` : null,
      meta?.kind ? `kind=${meta.kind}` : null,
      meta?.truncated ? "truncated=true" : null,
    ].filter(Boolean);
    const logText = tagParts.length > 0 ? `[${tagParts.join(" ")}] ${trimmed}` : trimmed;
    const attributionHint = meta?.tabName
      ? `ALWAYS name "${meta.tabName}" explicitly`
      : "ALWAYS state the exact project/tab name from this update";
    const truncationHint = meta?.truncated
      ? "; this excerpt is [truncated], so tell the user only what is stated and call getPaneContext if they ask for full details"
      : "";

    await Promise.all(
      active.map(async (session) => {
        this.recordTurn(session, "proactive", logText);
        try {
          await rpc.request("thread/realtime/appendText", {
            threadId: session.threadId,
            role: "developer",
            text: `[PROACTIVE WORKSPACE UPDATE — ${attributionHint}, announce concisely to the user in 1 short sentence${truncationHint}]: ${trimmed}`,
          });
        } catch {
          // Fallback to direct speakable text if appendText is rejected
          await rpc.request("thread/realtime/appendSpeech", {
            threadId: session.threadId,
            text: trimmed,
          }).catch(() => {});
        }
      })
    );
  }

  private handleRpcNotification(notif: CodexRpcNotification): void {
    if (!notif.method.startsWith("thread/realtime/")) return;
    const params = notif.params ?? {};
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const session = threadId ? this.threadToSession.get(threadId) : undefined;
    if (!session || session.closed) return;

    switch (notif.method) {
      case "thread/realtime/sdp": {
        const answerSdp = typeof params.sdp === "string" ? params.sdp : "";
        if (answerSdp && session.sdpResolve) {
          session.sdpResolve(answerSdp);
        }
        return;
      }
      case "thread/realtime/error": {
        const message = typeof params.message === "string" ? params.message : "Codex live voice error";
        if (session.sdpReject) {
          session.sdpReject(new Error(message));
          return;
        }
        this.emitToSession(session, { type: "error", code: "codex_live_error", message });
        this.finalizeSession(session, message);
        return;
      }
      case "thread/realtime/closed": {
        const reason = typeof params.reason === "string" ? params.reason : undefined;
        if (session.sdpReject) {
          session.sdpReject(new Error(reason || "Codex live voice session closed during startup"));
          return;
        }
        this.finalizeSession(session, reason);
        return;
      }
      case "thread/realtime/transcript/delta":
      case "thread/realtime/transcript/done": {
        const role = params.role === "user" || params.role === "assistant" ? params.role : null;
        if (!role) return;
        const isFinal = notif.method === "thread/realtime/transcript/done";
        const text = typeof (isFinal ? params.text : params.delta) === "string"
          ? String(isFinal ? params.text : params.delta)
          : "";
        if (!text.trim()) return;
        if (role === "user" && text.trim() === RICH_IDENTITY_VOICE_RULE) return;
    // Reset per-pane anti-poll window when a fresh user utterance completes.
    if (isFinal && role === "user") {
      session.recentContextReads.clear();
    }
    if (isFinal) {
      this.recordTurn(session, role, text.trim());
    }
        this.emitToSession(session, { type: "transcript", role, text, isFinal });
        return;
      }
    }
  }

  private async handleRpcRequest(client: CodexRpcClientLike, req: CodexRpcServerRequest): Promise<void> {
    if (req.method !== "item/tool/call") {
      client.respondError(req.id, { code: -32601, message: `Unsupported server request: ${req.method}` });
      return;
    }

    const params = req.params ?? {};
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const session = threadId ? this.threadToSession.get(threadId) : undefined;
    const toolName = typeof params.tool === "string" ? params.tool : "";
    const callId = typeof params.callId === "string" ? params.callId : String(req.id);
    const rawArgs = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};

    if (!session || session.closed || !toolName) {
      client.respond(req.id, {
        success: false,
        contentItems: [{ type: "inputText", text: JSON.stringify({ ok: false, error: "invalid_tool_call" }) }],
      });
      return;
    }

    // Anti-spin-poll guard: prevent the backing thread from calling getPaneContext 3-4+ times in a row
    // while waiting for an asynchronous coding agent to finish typing.
    if (toolName === "getPaneContext") {
      const targetKey = String(rawArgs.paneId ?? session.activePaneId ?? "active").trim().toLowerCase();
      const now = Date.now();
      const recent = (session.recentContextReads.get(targetKey) ?? []).filter((ts) => now - ts < 15_000);
      if (recent.length >= 2) {
        const throttledObj = {
          ok: true,
          throttled: true,
          message: "Already read this pane twice in the last 15 seconds. Do not poll again — answer from what you have or tell the user the agent is still working and you'll report when it finishes.",
        };
        this.recordTurn(session, "tool_result", formatToolResultForLog(toolName, throttledObj));
        client.respond(req.id, {
          success: true,
          contentItems: [{
            type: "inputText",
            text: JSON.stringify(throttledObj),
          }],
        });
        return;
      }
      recent.push(now);
      session.recentContextReads.set(targetKey, recent);
    }

    this.emitToSession(session, { type: "state", state: "thinking" });
    this.emitToSession(session, { type: "tool_call", name: toolName, args: rawArgs });
    this.recordTurn(session, "tool", undefined, { name: toolName, args: rawArgs });
    const startedAt = Date.now();
    const implicitActivePane = typeof rawArgs.paneId === "string" && rawArgs.paneId.trim() ? undefined : session.activePaneId;

    try {
      const result = (await this.options.onToolCall?.(
        { id: callId, name: toolName, arguments: rawArgs },
        { roomName: session.sessionId, activePaneId: session.activePaneId }
      )) ?? { ok: true };

      const durationMs = Date.now() - startedAt;
      const logicalOk = !(
        result &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        (result as Record<string, unknown>).ok === false
      );
      const text = typeof result === "string" ? result : JSON.stringify(result);
      this.recordTurn(
        session,
        "tool_result",
        formatToolResultForLog(toolName, result, { durationMs, activePaneId: implicitActivePane })
      );
      client.respond(req.id, {
        success: logicalOk,
        contentItems: [{ type: "inputText", text }],
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const errObj = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      const errText = JSON.stringify(errObj);
      this.recordTurn(
        session,
        "tool_result",
        formatToolResultForLog(toolName, errObj, { durationMs, activePaneId: implicitActivePane })
      );
      client.respond(req.id, {
        success: false,
        contentItems: [{ type: "inputText", text: errText }],
      });
    }
  }

  private recordTurn(
    session: ActiveCodexLiveSession,
    role: VoiceTurnRecord["role"],
    text?: string,
    toolCall?: { name: string; args: Record<string, unknown> }
  ): void {
    const rec: VoiceTurnRecord = {
      timestamp: new Date().toISOString(),
      roomName: session.sessionId,
      role,
      ...(text ? { text } : {}),
      ...(toolCall ? { toolCall } : {}),
    };
    session.turns.push(rec);
    if (session.turns.length > 200) session.turns.shift();
    appendVoiceLog(rec);
  }

  private archiveSession(session: ActiveCodexLiveSession): void {
    if (this.archivedSessionIds.has(session.sessionId)) return;
    this.archivedSessionIds.add(session.sessionId);
    if (session.turns.length === 0) return;
    this.archivedTurns.push(...session.turns);
    if (this.archivedTurns.length > 500) {
      this.archivedTurns.splice(0, this.archivedTurns.length - 500);
    }
  }

  private emitToSession(session: ActiveCodexLiveSession, event: CodexLiveClientEvent): void {
    for (const listener of session.listeners) {
      try { listener(event); } catch { /* ignore */ }
    }
  }

  private finalizeSession(session: ActiveCodexLiveSession, reason?: string): void {
    if (session.closed) return;
    this.recordTurn(
      session,
      "system",
      `SESSION_CLOSE ${JSON.stringify({
        threadId: session.threadId,
        reason: reason ?? "normal",
        durationMs: Math.max(0, Date.now() - session.startedAt),
        turns: session.turns.length,
      })}`
    );
    session.closed = true;
    const closedAt = Date.now();
    this.recentClosedSessions.set(session.sessionId, closedAt);
    this.pruneClosedSessions(closedAt);
    this.archiveSession(session);
    this.sessions.delete(session.sessionId);
    this.threadToSession.delete(session.threadId);
    this.emitToSession(session, { type: "closed", sessionId: session.sessionId, ...(reason ? { reason } : {}) });
    session.listeners.clear();
    try {
      rmSync(session.cwd, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}
