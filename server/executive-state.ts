import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  brazilLocalClock,
  EVENING_GRACE_MAX_AGE_SEC,
  EVENING_MAX_AGE_SEC,
  FAST_TTL_SEC,
  MAX_CLOCK_SKEW_SEC,
  SLOW_TTL_SEC,
  UNKNOWN_EVENING_DIGEST,
  UNKNOWN_EVENING_SUMMARY,
  UNKNOWN_EXECUTIVE_STATE,
  type EveningDigestCounts,
  type EveningDigestData,
  type EveningDigestItem,
  type EveningDigestOption,
  type ExecBusinessMilestones,
  type ExecEveningSummary,
  type ExecException,
  type ExecFleetAndRisk,
  type ExecFocusLeak,
  type ExecGeoSite,
  type ExecLaneMeta,
  type ExecMonitor,
  type ExecOpsHealth,
  type ExecOutcome,
  type ExecOverall,
  type ExecProjectRow,
  type ExecResources,
  type ExecStatus,
  type ExecutiveStateData,
} from "../shared/executive-state.ts";

export { UNKNOWN_EVENING_DIGEST, UNKNOWN_EXECUTIVE_STATE };

const DEFAULT_EXEC_PATH = join(homedir(), ".local/share/executive-state/executive-state.json");
const DEFAULT_EVENING_DIR = join(homedir(), ".cache/screenwatch/evening");
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const finiteNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const nullableNum = (v: unknown): { ok: true; val: number | null } | { ok: false } => {
  if (v === null) return { ok: true, val: null };
  const n = finiteNum(v);
  return n !== null ? { ok: true, val: n } : { ok: false };
};
const nullableStr = (v: unknown): { ok: true; val: string | null } | { ok: false } => {
  if (v === null) return { ok: true, val: null };
  return typeof v === "string" ? { ok: true, val: v } : { ok: false };
};
const strArr = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((item) => typeof item === "string") ? (v as string[]) : null;
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): v is T =>
  typeof v === "string" && allowed.includes(v as T);

const EXEC_STATUSES = ["ok", "warn", "down", "unknown"] as const;
const EXEC_OVERALLS = ["ok", "attention", "down", "unknown"] as const;
const EVENING_STATUSES = ["empty", "partial", "ready"] as const;
const ALL_EVENING_STATUSES = ["empty", "partial", "ready", "unknown"] as const;
const EXC_SEVERITIES = ["down", "unknown", "warn"] as const;
const EXC_DOMAINS = ["infra", "messages", "geo", "project", "focus"] as const;
const QUEUE_PHASES = ["running", "complete", "blocked", "unknown"] as const;
const PROGRESS_METHODS = ["milestone_weighted", "effort_weighted", "unknown"] as const;
const TIERS = ["primary", "secondary"] as const;
const GEO_SITE_STATUSES = ["PASS", "DEGRADED", "BLOCKED", "UNKNOWN"] as const;

const STATUS_RANK: Record<ExecStatus, number> = { ok: 0, warn: 1, unknown: 2, down: 3 };

function mergeExecStatus(...statuses: ExecStatus[]): ExecStatus {
  let best: ExecStatus = "ok";
  for (const s of statuses) {
    if (STATUS_RANK[s] > STATUS_RANK[best]) best = s;
  }
  return best;
}

function overallFromStatus(st: ExecStatus): ExecOverall {
  if (st === "down") return "down";
  if (st === "unknown") return "unknown";
  if (st === "warn") return "attention";
  return "ok";
}

function laneExpired(ts: number | null, nowSec: number, fixedMaxAgeSec: number): boolean {
  if (ts === null || !Number.isFinite(ts) || !Number.isFinite(nowSec)) return true;
  const age = nowSec - ts;
  return age > fixedMaxAgeSec || age < -MAX_CLOCK_SKEW_SEC;
}

function parseLaneMeta(raw: unknown, fixedTtl: number): ExecLaneMeta | null {
  if (!isRow(raw)) return null;
  const u = nullableNum(raw["updated_at"]);
  const ttl = finiteNum(raw["ttl_seconds"]);
  const err = nullableStr(raw["error"] ?? null);
  if (!u.ok || ttl === null || ttl <= 0 || typeof raw["stale"] !== "boolean" || !oneOf(raw["status"], EXEC_STATUSES) || !err.ok) {
    return null;
  }
  return {
    updated_at: u.val,
    ttl_seconds: fixedTtl,
    stale: raw["stale"],
    status: raw["status"],
    error: err.val,
  };
}

function parseResources(raw: unknown): ExecResources | null {
  if (!isRow(raw) || !oneOf(raw["status"], EXEC_STATUSES)) return null;
  const diskPct = nullableNum(raw["disk_root_pct"]);
  const diskFree = nullableNum(raw["disk_root_free_gb"]);
  const ramPct = nullableNum(raw["ram_used_pct"]);
  const ramAvail = nullableNum(raw["ram_avail_gb"]);
  const swapPct = nullableNum(raw["swap_used_pct"]);
  const swapGb = nullableNum(raw["swap_used_gb"]);
  const psiSome = nullableNum(raw["psi_mem_some_avg60"]);
  const psiFull = nullableNum(raw["psi_mem_full_avg60"]);
  const psiCpu = nullableNum(raw["psi_cpu_some_avg60"]);
  const reasons = strArr(raw["reasons"]);
  if (!diskPct.ok || !diskFree.ok || !ramPct.ok || !ramAvail.ok || !swapPct.ok || !swapGb.ok || !psiSome.ok || !psiFull.ok || !psiCpu.ok || !reasons) {
    return null;
  }
  const isUnk = raw["status"] === "unknown";
  return {
    status: raw["status"],
    disk_root_pct: isUnk ? null : diskPct.val,
    disk_root_free_gb: isUnk ? null : diskFree.val,
    ram_used_pct: isUnk ? null : ramPct.val,
    ram_avail_gb: isUnk ? null : ramAvail.val,
    swap_used_pct: isUnk ? null : swapPct.val,
    swap_used_gb: isUnk ? null : swapGb.val,
    psi_mem_some_avg60: isUnk ? null : psiSome.val,
    psi_mem_full_avg60: isUnk ? null : psiFull.val,
    psi_cpu_some_avg60: isUnk ? null : psiCpu.val,
    reasons,
  };
}

function parseOpsHealth(raw: unknown): ExecOpsHealth | null {
  if (!isRow(raw) || !oneOf(raw["status"], EXEC_STATUSES)) return null;
  const hw = raw["health_watch"];
  const sa = raw["status_alerts"];
  const res = parseResources(raw["resources"]);
  const monsRaw = raw["monitors"];
  const msg = raw["messages"];
  if (!isRow(hw) || !isRow(sa) || !res || !Array.isArray(monsRaw) || !isRow(msg)) return null;

  const hwOk = nullableNum(hw["ok_count"]);
  const hwTot = nullableNum(hw["total_count"]);
  const hwUpd = nullableNum(hw["updated_at"]);
  const hwDown = strArr(hw["down"]);
  const hwUnk = strArr(hw["unknown"]);
  const hwBrk = nullableStr(hw["broken_reason"] ?? null);
  if (!oneOf(hw["status"], EXEC_STATUSES) || !hwOk.ok || !hwTot.ok || !hwUpd.ok || !hwDown || !hwUnk || typeof hw["stale"] !== "boolean" || !hwBrk.ok) {
    return null;
  }

  const saRun = nullableNum(sa["jobs_running"]);
  const saStall = nullableNum(sa["jobs_stalled"]);
  const saUpd = nullableNum(sa["updated_at"]);
  const saEng = strArr(sa["engine_failed"]);
  const saGpu = strArr(sa["gpu_down"]);
  const saUnk = strArr(sa["unknown_sections"]);
  const saBrk = nullableStr(sa["broken_reason"] ?? null);
  if (!oneOf(sa["status"], EXEC_STATUSES) || !saRun.ok || !saStall.ok || !saUpd.ok || !saEng || !saGpu || !saUnk || typeof sa["stale"] !== "boolean" || !saBrk.ok) {
    return null;
  }

  const monitors: ExecMonitor[] = [];
  for (const m of monsRaw) {
    if (!isRow(m) || typeof m["unit"] !== "string" || typeof m["label"] !== "string" || !oneOf(m["status"], EXEC_STATUSES)) return null;
    const cad = finiteNum(m["cadence_seconds"]);
    const lastRun = nullableNum(m["last_run_at"]);
    if (cad === null || !lastRun.ok || typeof m["last_result"] !== "string" || typeof m["detail"] !== "string") return null;
    monitors.push({
      unit: m["unit"],
      label: m["label"],
      cadence_seconds: cad,
      last_run_at: lastRun.val,
      last_result: m["last_result"],
      status: m["status"],
      detail: m["detail"],
    });
  }

  const msgWait = nullableNum(msg["waiting"]);
  const msgStamp = nullableStr(msg["summary_stamp"] ?? null);
  if (!oneOf(msg["status"], EXEC_STATUSES) || !msgWait.ok || !msgStamp.ok || typeof msg["detail"] !== "string") return null;

  const opsMerged = mergeExecStatus(
    raw["status"],
    hw["status"],
    sa["status"],
    res.status,
    msg["status"],
    ...monitors.map((m) => m.status),
  );

  return {
    status: opsMerged,
    health_watch: {
      status: hw["status"],
      ok_count: hwOk.val,
      total_count: hwTot.val,
      down: hwDown,
      unknown: hwUnk,
      updated_at: hwUpd.val,
      stale: hw["stale"],
      broken_reason: hwBrk.val,
    },
    status_alerts: {
      status: sa["status"],
      jobs_running: saRun.val,
      jobs_stalled: saStall.val,
      engine_failed: saEng,
      gpu_down: saGpu,
      unknown_sections: saUnk,
      updated_at: saUpd.val,
      stale: sa["stale"],
      broken_reason: saBrk.val,
    },
    resources: res,
    monitors,
    messages: {
      status: msg["status"],
      waiting: msgWait.val,
      summary_stamp: msgStamp.val,
      detail: msg["detail"],
    },
  };
}

function parseFocusLeak(raw: unknown): ExecFocusLeak | null {
  if (!isRow(raw) || !oneOf(raw["status"], EXEC_STATUSES)) return null;
  const day = nullableStr(raw["day"] ?? null);
  const off = nullableNum(raw["off_window_leak_min"]);
  const dom = nullableNum(raw["domain_leak_min"]);
  const blk = nullableNum(raw["blocked_attempts"]);
  const ovDom = strArr(raw["override_domains"]);
  const ovSusp = raw["override_suspected"];
  if (!day.ok || !off.ok || !dom.ok || !blk.ok || !ovDom || !(ovSusp === null || typeof ovSusp === "boolean") || typeof raw["summary"] !== "string") {
    return null;
  }
  return {
    status: raw["status"],
    day: day.val,
    off_window_leak_min: off.val,
    domain_leak_min: dom.val,
    blocked_attempts: blk.val,
    override_suspected: ovSusp,
    override_domains: ovDom,
    summary: raw["summary"],
  };
}

function parseFleetAndRisk(raw: unknown): ExecFleetAndRisk | null {
  if (!isRow(raw) || !oneOf(raw["status"], EXEC_STATUSES) || typeof raw["herdr_ok"] !== "boolean") return null;
  const tot = nullableNum(raw["agents_total"]);
  const wrk = nullableNum(raw["agents_working"]);
  const blk = nullableNum(raw["agents_blocked"]);
  const dn = nullableNum(raw["agents_done"]);
  const idl = nullableNum(raw["agents_idle"]);
  const pns = nullableNum(raw["panes_total"]);
  const eq = raw["engine_queue"];
  const fl = parseFocusLeak(raw["focus_leak"]);
  if (!tot.ok || !wrk.ok || !blk.ok || !dn.ok || !idl.ok || !pns.ok || !isRow(eq) || !fl) return null;
  const eqIssues = strArr(eq["blocked_issues"]);
  if (!oneOf(eq["status"], EXEC_STATUSES) || !oneOf(eq["phase"], QUEUE_PHASES) || !eqIssues || typeof eq["detail"] !== "string") {
    return null;
  }
  return {
    status: raw["status"],
    herdr_ok: raw["herdr_ok"],
    agents_total: tot.val,
    agents_working: wrk.val,
    agents_blocked: blk.val,
    agents_done: dn.val,
    agents_idle: idl.val,
    panes_total: pns.val,
    engine_queue: {
      status: eq["status"],
      phase: eq["phase"],
      blocked_issues: eqIssues,
      detail: eq["detail"],
    },
    focus_leak: fl,
  };
}

function parseOutcome(raw: unknown): ExecOutcome | null {
  if (!isRow(raw) || (raw["status"] !== "ok" && raw["status"] !== "unknown")) return null;
  const val = nullableNum(raw["value"]);
  const reason = nullableStr(raw["reason"] ?? null);
  if (typeof raw["label"] !== "string" || typeof raw["unit"] !== "string" || !val.ok || !reason.ok) return null;
  return {
    status: raw["status"],
    label: raw["label"],
    value: raw["status"] === "ok" ? val.val : null,
    unit: raw["unit"],
    reason: reason.val,
  };
}

function parseBusinessMilestones(raw: unknown): ExecBusinessMilestones | null {
  if (!isRow(raw) || !oneOf(raw["status"], EXEC_STATUSES) || !Array.isArray(raw["projects"]) || !isRow(raw["geo"])) return null;

  const projects: ExecProjectRow[] = [];
  for (const p of raw["projects"]) {
    if (!isRow(p) || typeof p["key"] !== "string" || typeof p["name"] !== "string") return null;
    if (!oneOf(p["tier"], TIERS) || !oneOf(p["status"], EXEC_STATUSES) || !oneOf(p["progress_method"], PROGRESS_METHODS)) return null;
    const pct = nullableNum(p["progress_pct"]);
    const mDone = nullableNum(p["milestones_done"]);
    const mTot = nullableNum(p["milestones_total"]);
    const wrk = nullableNum(p["agents_working"]);
    const wait = nullableNum(p["waiting_for_founder"]);
    const outcome = parseOutcome(p["primary_outcome"]);
    const topBlk = nullableStr(p["top_blocker"] ?? null);
    if (!pct.ok || !mDone.ok || !mTot.ok || !wrk.ok || !wait.ok || !outcome || !topBlk.ok) return null;
    const validMethod = p["progress_method"] === "milestone_weighted" || p["progress_method"] === "effort_weighted";
    const projMerged = mergeExecStatus(
      p["status"],
      !validMethod ? "unknown" : "ok",
      p["tier"] === "primary" && outcome.status === "unknown" ? "unknown" : "ok",
    );
    projects.push({
      key: p["key"],
      name: p["name"],
      tier: p["tier"],
      status: projMerged,
      progress_pct: validMethod ? pct.val : null,
      progress_method: p["progress_method"],
      milestones_done: validMethod ? mDone.val : null,
      milestones_total: mTot.val,
      agents_working: wrk.val,
      waiting_for_founder: wait.val,
      primary_outcome: outcome,
      top_blocker: topBlk.val,
    });
  }

  const g = raw["geo"];
  if (!oneOf(g["status"], EXEC_STATUSES) || typeof g["source_url"] !== "string" || !isRow(g["totals"]) || !Array.isArray(g["sites"])) return null;
  const gBrk = nullableStr(g["broken_reason"] ?? null);
  const t = g["totals"];
  const tProj = nullableNum(t["projects"]);
  const tBlk = nullableNum(t["blocked"]);
  const tDeg = nullableNum(t["degraded"]);
  const tPass = nullableNum(t["passed"]);
  const tP0 = nullableNum(t["total_p0"]);
  const tP1 = nullableNum(t["total_p1"]);
  if (!gBrk.ok || !tProj.ok || !tBlk.ok || !tDeg.ok || !tPass.ok || !tP0.ok || !tP1.ok) return null;

  const sites: ExecGeoSite[] = [];
  for (const s of g["sites"]) {
    if (!isRow(s) || typeof s["id"] !== "string" || typeof s["domain"] !== "string" || !oneOf(s["status"], GEO_SITE_STATUSES) || typeof s["is_flagship"] !== "boolean") {
      return null;
    }
    const hs = nullableNum(s["health_score"]);
    const p0 = nullableNum(s["p0_count"]);
    const p1 = nullableNum(s["p1_count"]);
    const st = nullableNum(s["stub_families"]);
    const topIss = nullableStr(s["top_issue"] ?? null);
    const ixY = nullableNum(s["indexed_yandex"] ?? null);
    const ixG = nullableNum(s["indexed_google_pct"] ?? null);
    const clk = nullableNum(s["clicks_7d"] ?? null);
    if (!hs.ok || !p0.ok || !p1.ok || !st.ok || !topIss.ok || !ixY.ok || !ixG.ok || !clk.ok) return null;
    sites.push({
      id: s["id"],
      domain: s["domain"],
      status: s["status"],
      health_score: hs.val,
      p0_count: p0.val,
      p1_count: p1.val,
      stub_families: st.val,
      top_issue: topIss.val,
      is_flagship: s["is_flagship"],
      indexed_yandex: ixY.val,
      indexed_google_pct: ixG.val,
      clicks_7d: clk.val,
    });
  }

  const primaryStatuses = projects.filter((p) => p.tier === "primary").map((p) => p.status);
  return {
    status: mergeExecStatus(raw["status"], g["status"], ...primaryStatuses),
    projects,
    geo: {
      status: g["status"],
      source_url: g["source_url"],
      totals: {
        projects: tProj.val,
        blocked: tBlk.val,
        degraded: tDeg.val,
        passed: tPass.val,
        total_p0: tP0.val,
        total_p1: tP1.val,
      },
      sites,
      broken_reason: gBrk.val,
    },
  };
}

function parseExceptions(raw: unknown): ExecException[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ExecException[] = [];
  for (const e of raw) {
    if (!isRow(e) || typeof e["id"] !== "string" || !oneOf(e["severity"], EXC_SEVERITIES) || !oneOf(e["domain"], EXC_DOMAINS)) {
      return null;
    }
    const fix = nullableStr(e["fix_command"] ?? null);
    if (typeof e["label"] !== "string" || typeof e["text"] !== "string" || !fix.ok) return null;
    out.push({
      id: e["id"],
      severity: e["severity"],
      domain: e["domain"],
      label: e["label"],
      text: e["text"],
      fix_command: fix.val,
    });
  }
  return out;
}

function parseEveningCounts(raw: unknown, allowNulls: boolean): EveningDigestCounts | null {
  if (!isRow(raw)) return null;
  const total = nullableNum(raw["total"]);
  const queued = nullableNum(raw["queued"]);
  const ready = nullableNum(raw["ready"]);
  const manual = nullableNum(raw["needs_manual_check"]);
  const drafts = nullableNum(raw["drafts_ready"]);
  if (!total.ok || !queued.ok || !ready.ok || !manual.ok || !drafts.ok) return null;
  const vals = [total.val, queued.val, ready.val, manual.val, drafts.val];
  if (!allowNulls && vals.some((v) => v === null)) return null;
  for (const v of vals) {
    if (v !== null && (v < 0 || !Number.isInteger(v))) return null;
  }
  if (!allowNulls && total.val !== null && queued.val !== null && ready.val !== null && manual.val !== null && drafts.val !== null) {
    if (queued.val + ready.val + manual.val !== total.val || drafts.val > total.val) return null;
  }
  return {
    total: total.val,
    queued: queued.val,
    ready: ready.val,
    needs_manual_check: manual.val,
    drafts_ready: drafts.val,
  };
}

export function isDigestFreshForBrazilDay(day: string, generatedAtIso: string, nowMs: number): boolean {
  if (!ISO_DAY_RE.test(day)) return false;
  const genMs = Date.parse(generatedAtIso);
  if (!Number.isFinite(genMs)) return false;
  const ageSec = (nowMs - genMs) / 1000;
  if (ageSec < -MAX_CLOCK_SKEW_SEC || ageSec > EVENING_MAX_AGE_SEC) return false;
  const clock = brazilLocalClock(nowMs);
  if (day === clock.day) return true;
  // Between 00:00 and 03:15 America/Sao_Paulo (before the 03:00 overnight worker runs), yesterday's digest (<30h) stays valid
  if (day === clock.yesterday && clock.minutesOfDay <= 3 * 60 + 15 && ageSec <= EVENING_GRACE_MAX_AGE_SEC) {
    return true;
  }
  return false;
}

function parseExecEveningSummary(raw: unknown, nowMs: number): ExecEveningSummary | null {
  if (raw === undefined) return UNKNOWN_EVENING_SUMMARY;
  if (!isRow(raw) || !oneOf(raw["status"], ALL_EVENING_STATUSES)) return null;
  const day = nullableStr(raw["day"] ?? null);
  const gen = nullableStr(raw["generated_at"] ?? null);
  const brk = nullableStr(raw["broken_reason"] ?? null);
  if (!day.ok || !gen.ok || !brk.ok) return null;
  const allowNulls = raw["status"] === "unknown";
  const counts = parseEveningCounts(raw["counts"], allowNulls);
  if (!counts) return null;
  const win = typeof raw["review_window_local"] === "string" ? raw["review_window_local"] : "18:30-19:00";
  const staleFlag = Boolean(raw["stale"] === true);
  if (raw["status"] === "unknown" || staleFlag || !day.val || !gen.val || !isDigestFreshForBrazilDay(day.val, gen.val, nowMs)) {
    return {
      ...UNKNOWN_EVENING_SUMMARY,
      day: day.val,
      generated_at: gen.val,
      review_window_local: win,
      broken_reason: brk.val ?? "вечерний бриф устарел или отсутствует",
    };
  }
  return {
    status: raw["status"],
    day: day.val,
    generated_at: gen.val,
    review_window_local: win,
    counts,
    stale: false,
    broken_reason: null,
  };
}

/**
 * Strict fail-closed parser for ~/.local/share/executive-state/executive-state.json.
 * Performs full nested validation (no unsafe casts), enforces fixed hard TTLs (180s / 2700s / 60s skew),
 * and masks expired lane payloads to null/unknown while preserving fresh `down` faults from live lanes.
 */
export function parseExecutiveState(value: unknown, nowMs = Date.now()): ExecutiveStateData {
  if (!isRow(value) || value["version"] !== 2 || !Number.isFinite(nowMs)) return UNKNOWN_EXECUTIVE_STATE;
  const generatedAt = finiteNum(value["generated_at"]);
  const dayLocal = nullableStr(value["day_local"] ?? null);
  if (generatedAt === null || !dayLocal.ok) return UNKNOWN_EXECUTIVE_STATE;
  if (!oneOf(value["status"], EXEC_STATUSES) || !oneOf(value["overall"], EXEC_OVERALLS)) return UNKNOWN_EXECUTIVE_STATE;
  if (typeof value["stale"] !== "boolean") return UNKNOWN_EXECUTIVE_STATE;
  if (!isRow(value["lanes"])) return UNKNOWN_EXECUTIVE_STATE;

  const fastLane = parseLaneMeta(value["lanes"]["fast"], FAST_TTL_SEC);
  const slowLane = parseLaneMeta(value["lanes"]["slow"], SLOW_TTL_SEC);
  const opsHealth = parseOpsHealth(value["ops_health"]);
  const fleetAndRisk = parseFleetAndRisk(value["fleet_and_risk"]);
  const businessMilestones = parseBusinessMilestones(value["business_milestones"]);
  const exceptions = parseExceptions(value["exceptions"]);
  const eveningSummary = parseExecEveningSummary(value["evening_digest"], nowMs);

  if (!fastLane || !slowLane || !opsHealth || !fleetAndRisk || !businessMilestones || !exceptions || !eveningSummary) {
    return UNKNOWN_EXECUTIVE_STATE;
  }

  const fastAtField = value["fast_lane_at"] !== undefined ? nullableNum(value["fast_lane_at"]) : { ok: true as const, val: null };
  const slowAtField = value["slow_lane_at"] !== undefined ? nullableNum(value["slow_lane_at"]) : { ok: true as const, val: null };
  const bizAtField = value["biz_lane_at"] !== undefined ? nullableNum(value["biz_lane_at"]) : { ok: true as const, val: null };
  if (!fastAtField.ok || !slowAtField.ok || !bizAtField.ok) return UNKNOWN_EXECUTIVE_STATE;

  const nowSec = nowMs / 1000;
  const genSkew = nowSec - generatedAt < -MAX_CLOCK_SKEW_SEC;
  const fastTimestamps = [fastLane.updated_at, fastAtField.val].filter((x): x is number => x !== null);
  const slowTimestamps = [slowLane.updated_at, slowAtField.val, bizAtField.val].filter((x): x is number => x !== null);
  const fastAt = fastTimestamps.length > 0 ? Math.min(...fastTimestamps) : null;
  const slowAt = slowTimestamps.length > 0 ? Math.min(...slowTimestamps) : null;

  // Fixed hard TTL limits enforced across ALL supplied timestamps — a fresh alias NEVER hides a stale lane timestamp!
  const fastStale = genSkew || fastLane.stale || fastTimestamps.length === 0 || fastTimestamps.some((ts) => laneExpired(ts, nowSec, FAST_TTL_SEC));
  const slowStale = genSkew || slowLane.stale || slowTimestamps.length === 0 || slowTimestamps.some((ts) => laneExpired(ts, nowSec, SLOW_TTL_SEC));
  const anyStale = value["stale"] === true || fastStale || slowStale;

  const maskedOps: ExecOpsHealth = fastStale ? UNKNOWN_EXECUTIVE_STATE.ops_health : opsHealth;
  const maskedFocus: ExecFocusLeak = slowStale ? UNKNOWN_EXECUTIVE_STATE.fleet_and_risk.focus_leak : fleetAndRisk.focus_leak;
  const maskedFleet: ExecFleetAndRisk = fastStale
    ? { ...UNKNOWN_EXECUTIVE_STATE.fleet_and_risk, focus_leak: maskedFocus }
    : {
        ...fleetAndRisk,
        status: mergeExecStatus(fleetAndRisk.status, fleetAndRisk.engine_queue.status, maskedFocus.status),
        focus_leak: maskedFocus,
      };
  const maskedBusiness: ExecBusinessMilestones = slowStale
    ? UNKNOWN_EXECUTIVE_STATE.business_milestones
    : {
        ...businessMilestones,
        projects: businessMilestones.projects.map((p) => ({
          ...p,
          agents_working: fastStale ? null : p.agents_working,
        })),
      };
  const maskedEvening: ExecEveningSummary = fastStale ? UNKNOWN_EVENING_SUMMARY : eveningSummary;

  const maskedExceptions = exceptions.filter((e) => {
    const isSlowDomain = (e.domain === "geo" || e.domain === "project" || e.domain === "focus") && e.id !== "evening-digest";
    return isSlowDomain ? !slowStale : !fastStale;
  });

  const hasExplicitEvening = value["evening_digest"] !== undefined;
  const eveningFastStatus: ExecStatus = !hasExplicitEvening
    ? "ok"
    : maskedEvening.status === "unknown" || maskedEvening.stale
      ? "unknown"
      : "ok";

  const fastEffectiveStatus: ExecStatus = fastStale
    ? "unknown"
    : mergeExecStatus(fastLane.status, maskedOps.status, maskedFleet.status, maskedFleet.engine_queue.status, eveningFastStatus);
  const slowEffectiveStatus: ExecStatus = slowStale
    ? "unknown"
    : mergeExecStatus(slowLane.status, maskedBusiness.status, maskedBusiness.geo.status, maskedFocus.status);

  const rawStatus = value["status"];
  const effectiveStatus: ExecStatus = !fastStale && !slowStale
    ? mergeExecStatus(fastEffectiveStatus, slowEffectiveStatus, value["stale"] ? "unknown" : rawStatus, rawStatus === "down" ? "down" : "ok")
    : mergeExecStatus(fastEffectiveStatus, slowEffectiveStatus, "unknown");
  const effectiveOverall: ExecOverall = overallFromStatus(effectiveStatus);

  return {
    version: 2,
    generated_at: generatedAt,
    day_local: dayLocal.val,
    status: effectiveStatus,
    overall: effectiveOverall,
    stale: anyStale,
    fast_lane_at: fastAt,
    slow_lane_at: slowAt,
    biz_lane_at: slowAt,
    lanes: {
      fast: {
        updated_at: fastAt,
        ttl_seconds: FAST_TTL_SEC,
        stale: fastStale,
        status: fastEffectiveStatus,
        error: fastStale ? (fastLane.error ?? "быстрая линия устарела") : fastLane.error,
      },
      slow: {
        updated_at: slowAt,
        ttl_seconds: SLOW_TTL_SEC,
        stale: slowStale,
        status: slowEffectiveStatus,
        error: slowStale ? (slowLane.error ?? "медленная линия устарела") : slowLane.error,
      },
    },
    exceptions: maskedExceptions,
    ops_health: maskedOps,
    fleet_and_risk: maskedFleet,
    business_milestones: maskedBusiness,
    evening_digest: maskedEvening,
  };
}

function defaultExecPath(): string {
  const envHome = process.env["EXECUTIVE_STATE_HOME"]?.trim();
  return envHome ? join(envHome, "executive-state.json") : DEFAULT_EXEC_PATH;
}

function defaultEveningDir(): string {
  const swHome = process.env["SCREENWATCH_HOME"]?.trim();
  return swHome ? join(swHome, "evening") : DEFAULT_EVENING_DIR;
}

/** Read executive-state.json directly from local disk (<2ms); never calls upstream APIs. */
export async function readExecutiveState(filePath?: string, nowMs = Date.now()): Promise<ExecutiveStateData> {
  const resolved = filePath ?? defaultExecPath();
  try {
    const raw = await readFile(resolved, "utf8");
    return parseExecutiveState(JSON.parse(raw), nowMs);
  } catch {
    return UNKNOWN_EXECUTIVE_STATE;
  }
}

export function brazilLocalDay(nowMs = Date.now()): string {
  return brazilLocalClock(nowMs).day;
}

export function parseEveningDigest(value: unknown, nowMs = Date.now()): EveningDigestData {
  if (!isRow(value) || value["version"] !== 1 || !Number.isFinite(nowMs)) return UNKNOWN_EVENING_DIGEST;
  if (!oneOf(value["status"], EVENING_STATUSES)) return UNKNOWN_EVENING_DIGEST;
  if (typeof value["day"] !== "string" || !ISO_DAY_RE.test(value["day"]) || typeof value["generated_at"] !== "string") {
    return UNKNOWN_EVENING_DIGEST;
  }
  const reviewWin = typeof value["review_window_local"] === "string" ? value["review_window_local"] : "18:30-19:00";
  if (!isDigestFreshForBrazilDay(value["day"], value["generated_at"], nowMs)) {
    return {
      ...UNKNOWN_EVENING_DIGEST,
      day: value["day"],
      generated_at: value["generated_at"],
      review_window_local: reviewWin,
      broken_reason: "вечерний бриф устарел",
    };
  }
  const counts = parseEveningCounts(value["counts"], false);
  if (!counts || counts.total === null || !Array.isArray(value["items"])) return UNKNOWN_EVENING_DIGEST;

  // Reject inconsistent counts vs items array (never drop corrupt items silently!)
  if (value["items"].length !== counts.total) return UNKNOWN_EVENING_DIGEST;
  if (value["status"] === "empty" && counts.total !== 0) return UNKNOWN_EVENING_DIGEST;
  if ((value["status"] === "ready" || value["status"] === "partial") && counts.total === 0) return UNKNOWN_EVENING_DIGEST;

  const items: EveningDigestItem[] = [];
  for (const rawItem of value["items"]) {
    if (!isRow(rawItem)) return UNKNOWN_EVENING_DIGEST;
    if (!(typeof rawItem["id"] === "number" && Number.isFinite(rawItem["id"]) || typeof rawItem["id"] === "string" && rawItem["id"].length > 0)) {
      return UNKNOWN_EVENING_DIGEST;
    }
    if (typeof rawItem["title"] !== "string" || rawItem["title"].trim().length === 0 || typeof rawItem["track"] !== "string" || typeof rawItem["status"] !== "string") {
      return UNKNOWN_EVENING_DIGEST;
    }
    if (rawItem["options"] !== undefined && !Array.isArray(rawItem["options"])) return UNKNOWN_EVENING_DIGEST;
    const rawOpts = Array.isArray(rawItem["options"]) ? rawItem["options"] : [];
    const options: EveningDigestOption[] = [];
    for (const o of rawOpts.slice(0, 5)) {
      if (!isRow(o) || typeof o["name"] !== "string" || o["name"].trim().length === 0) return UNKNOWN_EVENING_DIGEST;
      options.push({
        name: o["name"],
        price: o["price"] !== undefined ? String(o["price"]) : undefined,
        summary: o["summary"] !== undefined ? String(o["summary"]) : undefined,
        risk: o["risk"] !== undefined ? String(o["risk"]) : undefined,
        url: typeof o["url"] === "string" ? o["url"] : undefined,
      });
    }
    if (rawItem["next_action"] !== undefined && !isRow(rawItem["next_action"])) return UNKNOWN_EVENING_DIGEST;
    if (rawItem["draft"] !== undefined && !isRow(rawItem["draft"])) return UNKNOWN_EVENING_DIGEST;
    if (rawItem["evaluator_passed"] !== undefined && typeof rawItem["evaluator_passed"] !== "boolean") {
      return UNKNOWN_EVENING_DIGEST;
    }
    const evPassed = rawItem["evaluator_passed"] === true;
    if (rawItem["status"] === "ready" && !evPassed) return UNKNOWN_EVENING_DIGEST;
    const na = isRow(rawItem["next_action"]) ? rawItem["next_action"] : {};
    const dr = isRow(rawItem["draft"]) ? rawItem["draft"] : {};
    items.push({
      id: rawItem["id"],
      entity_key: typeof rawItem["entity_key"] === "string" ? rawItem["entity_key"] : "",
      track: rawItem["track"],
      title: rawItem["title"],
      status: rawItem["status"],
      decision_summary: typeof rawItem["decision_summary"] === "string" ? rawItem["decision_summary"] : "",
      options,
      next_action: {
        kind: typeof na["kind"] === "string" ? na["kind"] : "decide_only",
        text: typeof na["text"] === "string" ? na["text"] : "",
      },
      draft: {
        channel: typeof dr["channel"] === "string" ? dr["channel"] : "none",
        recipient: typeof dr["recipient"] === "string" ? dr["recipient"] : "",
        body: typeof dr["body"] === "string" ? dr["body"] : "",
        auto_send: false,
      },
      evaluator_passed: evPassed,
    });
  }

  const readyItems = items.filter((i) => i.status === "ready").length;
  const queuedItems = items.filter((i) => i.status === "queued").length;
  const draftItems = items.filter((i) => i.draft.channel !== "none" && i.draft.body.trim().length > 0).length;
  if (readyItems !== counts.ready || queuedItems !== counts.queued || draftItems !== counts.drafts_ready) {
    return UNKNOWN_EVENING_DIGEST;
  }

  return {
    status: value["status"],
    day: value["day"],
    generated_at: value["generated_at"],
    review_window_local: reviewWin,
    counts,
    items,
    broken_reason: null,
  };
}

/** Read today's evening personal-ops digest JSON from local cache (with 00:00-03:15 Brazil grace fallback). */
export async function readEveningDigest(dirPath?: string, nowMs = Date.now()): Promise<EveningDigestData> {
  const dir = dirPath ?? defaultEveningDir();
  const clock = brazilLocalClock(nowMs);
  const candidates = clock.minutesOfDay <= 3 * 60 + 15 ? [clock.day, clock.yesterday] : [clock.day];
  for (const d of candidates) {
    try {
      const raw = await readFile(join(dir, `${d}.json`), "utf8");
      const parsed = parseEveningDigest(JSON.parse(raw), nowMs);
      if (parsed.status !== "unknown") return parsed;
    } catch {
      // Try fallback candidate if inside 00:00-03:15 grace window
    }
  }
  return { ...UNKNOWN_EVENING_DIGEST, day: clock.day, broken_reason: `нет брифа за ${clock.day}` };
}
