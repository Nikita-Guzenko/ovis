/**
 * The project drawer's data (NIK-707): Linear issues grouped by project, read by
 * server/project-board.ts. `approve` and `decide` and `wait` wait for the user; `blocked` waits
 * on someone outside.
 */
export type BoardTaskStatus = "approve" | "decide" | "wait" | "doing" | "blocked";

export interface BoardTask {
  key: string;
  title: string;
  status: BoardTaskStatus;
  /** DoD checkboxes ticked and in all, from the issue description; total 0 when it has none */
  checked: number;
  total: number;
}

export interface BoardProject {
  name: string;
  tasks: BoardTask[];
  /** issues completed in the last 2 days */
  done: { key: string; title: string }[];
  /** issues in Next: their count and the first two keys in Linear's order */
  next: { count: number; keys: string[] };
}

/** Optional local worker telemetry (NIK-710); unknown never means zero workers. */
export interface ForemanCounter {
  id: string;
  issue: string;
  name: string;
  value: number | null;
  rate_per_hour: number | null;
  eta_hours: number | null;
  flags: string[];
}

export interface ForemanBoardData {
  status: "ok" | "unknown";
  generated_at: number | null;
  jobs: ForemanCounter[] | null;
}

/**
 * The status snapshot (NIK-834): `status-alerts board --json`, written every 2 minutes by status-alerts.timer
 * (~/Business/operations/status-alerts). Times are epoch seconds. A section whose probe failed is "unknown",
 * never an empty "ok": unknown does not mean nothing runs. Agents are not here: the drawer reads herdr panes live.
 */
export type StatusJobState = "running" | "stalled" | "unknown" | "done";

export interface StatusJob {
  id: string;
  issue: string;
  issue_title: string | null;
  /** the foreman registration name: the job's step */
  name: string;
  state: StatusJobState;
  value: number | null;
  target: number | null;
  percent: number | null;
  rate_per_hour: number | null;
  eta_hours: number | null;
  /** last time the count grew; null when no growth was seen since the job started */
  moved_at: number | null;
  /** since when the count has this value */
  value_since: number | null;
}

export type StatusEngineState = "running" | "idle" | "failed" | "missing" | "unknown";

export interface StatusEngineUnit {
  name: string;
  state: StatusEngineState;
  since: number | null;
  exit_status: string | null;
}

export type StatusGpuState = "up" | "down" | "unknown";

export interface StatusGpu {
  name: string;
  state: StatusGpuState;
  model: string | null;
  running: number | null;
  waiting: number | null;
  tokens_per_second: number | null;
  detail: string | null;
}

/** health-watch (NIK-851): one connection or AI quota check; a fixed check is "ok" with `fixed` set. */
export type StatusHealthState = "ok" | "down" | "unknown";

export interface StatusHealthCheck {
  name: string;
  status: StatusHealthState;
  text: string;
  fixed: string | null;
}

export interface StatusSection<T> {
  status: "ok" | "unknown";
  rows: T[];
}

export interface StatusBoardData {
  status: "ok" | "unknown";
  generated_at: number | null;
  /** hidden_stale: foreman registrations hidden because their worktree is gone */
  jobs: StatusSection<StatusJob> & { hidden_stale: number | null };
  engine: StatusSection<StatusEngineUnit>;
  gpu: StatusSection<StatusGpu>;
  /** generated_at: health-watch's own run time; it has its own 10-min timer, so it goes stale on its own */
  health: StatusSection<StatusHealthCheck> & { generated_at: number | null };
}

/** One value for "no snapshot" on both sides: the server's failed read and the client's not-loaded-yet. */
export const UNKNOWN_STATUS_BOARD: StatusBoardData = {
  status: "unknown", generated_at: null,
  jobs: { status: "unknown", rows: [], hidden_stale: null },
  engine: { status: "unknown", rows: [] },
  gpu: { status: "unknown", rows: [] },
  health: { status: "unknown", rows: [], generated_at: null },
};

/**
 * The daily view: `daily-view json`, three summary lines you can scan in 3 seconds (what is broken, who waits
 * for a reply, one tip) and at most one action. Times are epoch seconds. A failed or malformed read is "unknown"
 * on every line, never "OK": the source being down does not mean all works.
 */
export type DailyViewLineStatus = "ok" | "waiting" | "down" | "unknown";
export type DailyViewOverall = "ok" | "attention" | "down" | "unknown";

export interface DailyViewLine {
  id: "system" | "messages" | "tip";
  label: string;
  status: DailyViewLineStatus;
  badge: string;
  text: string;
}

export interface DailyViewAction {
  kind: "send_draft" | "check_issue" | "try_tip" | "none";
  text: string;
  /** a command the user copies and runs himself, for example "send 1"; Ovis never runs it */
  command: string | null;
  draft_preview: string | null;
}

export interface DailyViewData {
  status: "ok" | "unknown";
  generated_at: number | null;
  /** YYYY-MM-DD of the view's day */
  day: string | null;
  overall: DailyViewOverall;
  lines: DailyViewLine[];
  action: DailyViewAction;
}

/** One value for "no daily view" on both sides: the server's failed read and the client's not-loaded or stale one. */
export const UNKNOWN_DAILY_VIEW: DailyViewData = {
  status: "unknown", generated_at: null, day: null, overall: "unknown",
  lines: [
    { id: "system", label: "Система", status: "unknown", badge: "?", text: "нет данных" },
    { id: "messages", label: "Ждут ответа", status: "unknown", badge: "?", text: "нет данных" },
    { id: "tip", label: "Совет дня", status: "unknown", badge: "?", text: "нет данных" },
  ],
  action: { kind: "none", text: "", command: null, draft_preview: null },
};

import type { EveningDigestData, ExecutiveStateData } from "./executive-state.ts";

export interface ProjectBoardData {
  foreman?: ForemanBoardData;
  status?: StatusBoardData;
  dailyView?: DailyViewData;
  executiveState?: ExecutiveStateData;
  eveningDigest?: EveningDigestData;
  projects: BoardProject[] | null;
  checkedAt: string | null;
  stale: boolean;
}
