/**
 * Executive Control Plane (NIK-1021) + Evening Personal-Ops Digest (NIK-1019) shared contracts.
 *
 * Blind-green invariant: missing, stale, corrupt, or unverified telemetry ALWAYS uses
 * `status: "unknown"` and `null` numbers — never 0, 0%, or "ok".
 */

export type ExecStatus = "ok" | "warn" | "down" | "unknown";
export type ExecOverall = "ok" | "attention" | "down" | "unknown";
export type ProgressMethod = "milestone_weighted" | "effort_weighted" | "unknown";

export const FAST_TTL_SEC = 180;
export const SLOW_TTL_SEC = 2700;
export const MAX_CLOCK_SKEW_SEC = 60;
export const EVENING_MAX_AGE_SEC = 36 * 3600;
export const EVENING_GRACE_MAX_AGE_SEC = 30 * 3600;

// Backwards-compatible aliases
export const EXEC_FAST_MAX_AGE_SECONDS = FAST_TTL_SEC;
export const EXEC_SLOW_MAX_AGE_SECONDS = SLOW_TTL_SEC;

export interface ExecLaneMeta {
  updated_at: number | null;
  ttl_seconds: number;
  stale: boolean;
  status: ExecStatus;
  error: string | null;
}

export interface ExecException {
  id: string;
  severity: "down" | "unknown" | "warn";
  domain: "infra" | "messages" | "geo" | "project" | "focus";
  label: string;
  text: string;
  fix_command: string | null;
}

export interface ExecResources {
  status: ExecStatus;
  disk_root_pct: number | null;
  disk_root_free_gb: number | null;
  ram_used_pct: number | null;
  ram_avail_gb: number | null;
  swap_used_pct: number | null;
  swap_used_gb: number | null;
  psi_mem_some_avg60: number | null;
  psi_mem_full_avg60: number | null;
  psi_cpu_some_avg60: number | null;
  reasons: string[];
}

export interface ExecMonitor {
  unit: string;
  label: string;
  cadence_seconds: number;
  last_run_at: number | null;
  last_result: string;
  status: ExecStatus;
  detail: string;
}

export interface ExecOpsHealth {
  status: ExecStatus;
  health_watch: {
    status: ExecStatus;
    ok_count: number | null;
    total_count: number | null;
    down: string[];
    unknown: string[];
    updated_at: number | null;
    stale: boolean;
    broken_reason: string | null;
  };
  status_alerts: {
    status: ExecStatus;
    jobs_running: number | null;
    jobs_stalled: number | null;
    engine_failed: string[];
    gpu_down: string[];
    unknown_sections: string[];
    updated_at: number | null;
    stale: boolean;
    broken_reason: string | null;
  };
  resources: ExecResources;
  monitors: ExecMonitor[];
  messages: {
    status: ExecStatus;
    waiting: number | null;
    summary_stamp: string | null;
    detail: string;
  };
}

export interface ExecFocusLeak {
  status: ExecStatus;
  day: string | null;
  off_window_leak_min: number | null;
  domain_leak_min: number | null;
  blocked_attempts: number | null;
  override_suspected: boolean | null;
  override_domains: string[];
  summary: string;
}

export interface ExecFleetAndRisk {
  status: ExecStatus;
  herdr_ok: boolean;
  agents_total: number | null;
  agents_working: number | null;
  agents_blocked: number | null;
  agents_done: number | null;
  agents_idle: number | null;
  panes_total: number | null;
  engine_queue: {
    status: ExecStatus;
    phase: "running" | "complete" | "blocked" | "unknown";
    blocked_issues: string[];
    detail: string;
  };
  focus_leak: ExecFocusLeak;
}

export interface ExecOutcome {
  status: "ok" | "unknown";
  label: string;
  value: number | null;
  unit: string;
  reason: string | null;
}

export interface ExecProjectRow {
  key: string;
  name: string;
  tier: "primary" | "secondary";
  status: ExecStatus;
  progress_pct: number | null;
  progress_method: ProgressMethod;
  milestones_done: number | null;
  milestones_total: number | null;
  agents_working: number | null;
  waiting_for_founder: number | null;
  primary_outcome: ExecOutcome;
  top_blocker: string | null;
}

export interface ExecGeoSite {
  id: string;
  domain: string;
  status: "PASS" | "DEGRADED" | "BLOCKED" | "UNKNOWN";
  health_score: number | null;
  p0_count: number | null;
  p1_count: number | null;
  stub_families: number | null;
  top_issue: string | null;
  is_flagship: boolean;
  indexed_yandex: number | null;
  indexed_google_pct: number | null;
  clicks_7d: number | null;
}

export interface ExecBusinessMilestones {
  status: ExecStatus;
  projects: ExecProjectRow[];
  geo: {
    status: ExecStatus;
    source_url: string;
    totals: {
      projects: number | null;
      blocked: number | null;
      degraded: number | null;
      passed: number | null;
      total_p0: number | null;
      total_p1: number | null;
    };
    sites: ExecGeoSite[];
    broken_reason: string | null;
  };
}

export interface EveningDigestCounts {
  total: number | null;
  queued: number | null;
  ready: number | null;
  needs_manual_check: number | null;
  drafts_ready: number | null;
}

export interface ExecEveningSummary {
  status: "empty" | "partial" | "ready" | "unknown";
  day: string | null;
  generated_at: string | null;
  review_window_local: string;
  counts: EveningDigestCounts;
  stale: boolean;
  broken_reason: string | null;
}

export interface EveningDigestOption {
  name: string;
  price?: string;
  summary?: string;
  risk?: string;
  url?: string;
}

export interface EveningDigestItem {
  id: number | string;
  entity_key: string;
  track: string;
  title: string;
  status: string;
  decision_summary: string;
  options: EveningDigestOption[];
  next_action: {
    kind: string;
    text: string;
  };
  draft: {
    channel: string;
    recipient: string;
    body: string;
    auto_send: false;
  };
  evaluator_passed: boolean;
}

export interface EveningDigestData {
  status: "empty" | "partial" | "ready" | "unknown";
  day: string | null;
  generated_at: string | null;
  review_window_local: string;
  counts: EveningDigestCounts;
  items: EveningDigestItem[];
  broken_reason: string | null;
}

export interface ExecutiveStateData {
  version: 2;
  generated_at: number | null;
  day_local: string | null;
  status: ExecStatus;
  overall: ExecOverall;
  stale: boolean;
  fast_lane_at: number | null;
  slow_lane_at: number | null;
  biz_lane_at: number | null;
  lanes: {
    fast: ExecLaneMeta;
    slow: ExecLaneMeta;
  };
  exceptions: ExecException[];
  ops_health: ExecOpsHealth;
  fleet_and_risk: ExecFleetAndRisk;
  business_milestones: ExecBusinessMilestones;
  evening_digest: ExecEveningSummary;
}

export const UNKNOWN_EVENING_SUMMARY: ExecEveningSummary = {
  status: "unknown",
  day: null,
  generated_at: null,
  review_window_local: "18:30-19:00",
  counts: { total: null, queued: null, ready: null, needs_manual_check: null, drafts_ready: null },
  stale: true,
  broken_reason: "нет данных вечернего брифа",
};

export const UNKNOWN_EVENING_DIGEST: EveningDigestData = {
  status: "unknown",
  day: null,
  generated_at: null,
  review_window_local: "18:30-19:00",
  counts: { total: null, queued: null, ready: null, needs_manual_check: null, drafts_ready: null },
  items: [],
  broken_reason: "нет данных вечернего брифа",
};

export const UNKNOWN_EXECUTIVE_STATE: ExecutiveStateData = {
  version: 2,
  generated_at: null,
  day_local: null,
  status: "unknown",
  overall: "unknown",
  stale: true,
  fast_lane_at: null,
  slow_lane_at: null,
  biz_lane_at: null,
  lanes: {
    fast: { updated_at: null, ttl_seconds: FAST_TTL_SEC, stale: true, status: "unknown", error: "нет данных" },
    slow: { updated_at: null, ttl_seconds: SLOW_TTL_SEC, stale: true, status: "unknown", error: "нет данных" },
  },
  exceptions: [],
  ops_health: {
    status: "unknown",
    health_watch: { status: "unknown", ok_count: null, total_count: null, down: [], unknown: [], updated_at: null, stale: true, broken_reason: "нет данных" },
    status_alerts: { status: "unknown", jobs_running: null, jobs_stalled: null, engine_failed: [], gpu_down: [], unknown_sections: [], updated_at: null, stale: true, broken_reason: "нет данных" },
    resources: { status: "unknown", disk_root_pct: null, disk_root_free_gb: null, ram_used_pct: null, ram_avail_gb: null, swap_used_pct: null, swap_used_gb: null, psi_mem_some_avg60: null, psi_mem_full_avg60: null, psi_cpu_some_avg60: null, reasons: [] },
    monitors: [],
    messages: { status: "unknown", waiting: null, summary_stamp: null, detail: "нет данных" },
  },
  fleet_and_risk: {
    status: "unknown",
    herdr_ok: false,
    agents_total: null,
    agents_working: null,
    agents_blocked: null,
    agents_done: null,
    agents_idle: null,
    panes_total: null,
    engine_queue: { status: "unknown", phase: "unknown", blocked_issues: [], detail: "нет данных" },
    focus_leak: { status: "unknown", day: null, off_window_leak_min: null, domain_leak_min: null, blocked_attempts: null, override_suspected: null, override_domains: [], summary: "нет данных" },
  },
  business_milestones: {
    status: "unknown",
    projects: [],
    geo: {
      status: "unknown",
      source_url: "",
      totals: { projects: null, blocked: null, degraded: null, passed: null, total_p0: null, total_p1: null },
      sites: [],
      broken_reason: "нет данных",
    },
  },
  evening_digest: UNKNOWN_EVENING_SUMMARY,
};

export function brazilLocalClock(nowMs: number): { day: string; yesterday: string; minutesOfDay: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const extract = (ms: number) => {
    const parts = fmt.formatToParts(new Date(ms));
    const y = parts.find((p) => p.type === "year")?.value ?? "1970";
    const m = parts.find((p) => p.type === "month")?.value ?? "01";
    const d = parts.find((p) => p.type === "day")?.value ?? "01";
    const hr = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
    const mn = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
    return { day: `${y}-${m}-${d}`, minutesOfDay: hr * 60 + mn };
  };
  const cur = extract(nowMs);
  const prev = extract(nowMs - 24 * 3600 * 1000);
  return { day: cur.day, yesterday: prev.day, minutesOfDay: cur.minutesOfDay };
}
