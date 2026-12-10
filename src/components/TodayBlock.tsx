import { useState } from "react";
import { UNKNOWN_DAILY_VIEW, type DailyViewData, type DailyViewLineStatus, type DailyViewOverall } from "../../shared/project-board.ts";
import {
  FAST_TTL_SEC,
  MAX_CLOCK_SKEW_SEC,
  SLOW_TTL_SEC,
  type ExecException,
  type ExecProjectRow,
  type ExecStatus,
  type ExecutiveStateData,
} from "../../shared/executive-state.ts";
import { copyText } from "../lib/clipboard.ts";
import "./TodayBlock.css";

/*
 * The "Сегодня" block v2 (NIK-853 + NIK-1021): zero-scroll 4-band executive control plane at the top
 * of the project drawer. Preserves the strict 3-line daily-view contract (Система / Ждут ответа /
 * Совет дня with deterministic P2 appSites leak alerts) and surfaces Ops/VPS resources, Fleet/Risk,
 * Business Milestones (earned-value %M/%E), and :8788 GEO funnel at 0 clicks.
 * Blind-green invariant: stale, missing, or unknown telemetry always renders "?" / hollow ring, never OK or 0.
 */

/** Older than this is unknown: the view is rebuilt more often, so an old one means its timer stopped. */
export const DAILY_VIEW_MAX_AGE_SECONDS = 25 * 60;

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function dailyViewShown(data: DailyViewData | undefined, nowMs: number): DailyViewData {
  if (data === undefined || data.status !== "ok" || !isFiniteNum(data.generated_at) || !isFiniteNum(nowMs)) {
    return UNKNOWN_DAILY_VIEW;
  }
  const age = nowMs / 1000 - data.generated_at;
  if (!Number.isFinite(age) || age > DAILY_VIEW_MAX_AGE_SECONDS || age < -MAX_CLOCK_SKEW_SEC) {
    return UNKNOWN_DAILY_VIEW;
  }
  return data;
}

const EXEC_RANK: Record<ExecStatus, number> = { ok: 0, warn: 1, unknown: 2, down: 3 };
const OVERALL_RANK: Record<DailyViewOverall, number> = { ok: 0, attention: 1, unknown: 2, down: 3 };

function mergeExec(...list: ExecStatus[]): ExecStatus {
  let best: ExecStatus = "ok";
  for (const st of list) {
    const norm: ExecStatus = st === "down" || st === "unknown" || st === "warn" || st === "ok" ? st : "unknown";
    if (EXEC_RANK[norm] > EXEC_RANK[best]) best = norm;
  }
  return best;
}

function execToOverall(st: ExecStatus): DailyViewOverall {
  if (st === "down") return "down";
  if (st === "unknown") return "unknown";
  if (st === "warn") return "attention";
  return "ok";
}

function mergeOverall(a: DailyViewOverall, b: DailyViewOverall): DailyViewOverall {
  return OVERALL_RANK[a] >= OVERALL_RANK[b] ? a : b;
}

export interface EvaluatedExecutiveState {
  data: ExecutiveStateData;
  fastStale: boolean;
  slowStale: boolean;
  fastAgeMin: number | null;
  slowAgeMin: number | null;
  effectiveStatus: ExecStatus;
  effectiveOverall: DailyViewOverall;
  activeExceptions: ExecException[];
}

export function executiveStateShown(exec: ExecutiveStateData | undefined, nowMs: number): EvaluatedExecutiveState | null {
  if (exec === undefined || !isFiniteNum(nowMs)) return null;
  const nowSec = nowMs / 1000;
  const genAt = isFiniteNum(exec.generated_at) ? exec.generated_at : null;
  const genSkew = genAt !== null && nowSec - genAt < -MAX_CLOCK_SKEW_SEC;

  const fastTimestamps = [exec.fast_lane_at, exec.lanes?.fast?.updated_at].filter(isFiniteNum);
  const slowTimestamps = [exec.slow_lane_at, exec.biz_lane_at, exec.lanes?.slow?.updated_at].filter(isFiniteNum);
  const fastAt = fastTimestamps.length > 0 ? Math.min(...fastTimestamps) : null;
  const slowAt = slowTimestamps.length > 0 ? Math.min(...slowTimestamps) : null;

  // Fixed hard TTLs (180s fast / 2700s slow / 60s clock skew) across ALL supplied timestamps!
  const fastAge = fastAt === null ? null : nowSec - fastAt;
  const slowAge = slowAt === null ? null : nowSec - slowAt;
  const fastStale =
    genAt === null ||
    genSkew ||
    Boolean(exec.lanes?.fast?.stale) ||
    fastTimestamps.length === 0 ||
    fastTimestamps.some((ts) => {
      const a = nowSec - ts;
      return !Number.isFinite(a) || a > FAST_TTL_SEC || a < -MAX_CLOCK_SKEW_SEC;
    });
  const slowStale =
    genAt === null ||
    genSkew ||
    Boolean(exec.lanes?.slow?.stale) ||
    slowTimestamps.length === 0 ||
    slowTimestamps.some((ts) => {
      const a = nowSec - ts;
      return !Number.isFinite(a) || a > SLOW_TTL_SEC || a < -MAX_CLOCK_SKEW_SEC;
    });

  const fastStatus: ExecStatus = fastStale
    ? "unknown"
    : mergeExec(
        exec.lanes?.fast?.status ?? "unknown",
        exec.ops_health?.status ?? "unknown",
        exec.ops_health?.resources?.status ?? "unknown",
        exec.ops_health?.health_watch?.status ?? "unknown",
        exec.ops_health?.status_alerts?.status ?? "unknown",
        exec.ops_health?.messages?.status ?? "unknown",
        exec.fleet_and_risk?.status ?? "unknown",
        exec.fleet_and_risk?.engine_queue?.status ?? "unknown",
      );
  const primStatuses = Array.isArray(exec.business_milestones?.projects)
    ? exec.business_milestones.projects.filter((p) => p?.tier === "primary").map((p) => p.status)
    : [];
  const slowStatus: ExecStatus = slowStale
    ? "unknown"
    : mergeExec(
        exec.lanes?.slow?.status ?? "unknown",
        exec.business_milestones?.status ?? "unknown",
        exec.business_milestones?.geo?.status ?? "unknown",
        exec.fleet_and_risk?.focus_leak?.status ?? "unknown",
        ...primStatuses,
      );

  const effectiveStatus: ExecStatus = !fastStale && !slowStale
    ? mergeExec(fastStatus, slowStatus, exec.stale ? "unknown" : exec.status, exec.status === "down" ? "down" : "ok")
    : mergeExec(fastStatus, slowStatus, "unknown");

  const rawExceptions = Array.isArray(exec.exceptions) ? exec.exceptions : [];
  const activeExceptions: ExecException[] = [];
  if (fastStale) {
    activeExceptions.push({
      id: "fast-lane-stale",
      severity: "unknown",
      domain: "infra",
      label: "Fast Lane",
      text: genSkew ? "рассинхрон часов" : "быстрая телеметрия устарела",
      fix_command: null,
    });
  }
  if (slowStale) {
    activeExceptions.push({
      id: "slow-lane-stale",
      severity: "unknown",
      domain: "project",
      label: "Slow Lane",
      text: genSkew ? "рассинхрон часов" : "данные портфеля/GEO устарели",
      fix_command: null,
    });
  }
  for (const e of rawExceptions) {
    if (!e || typeof e !== "object") continue;
    const isSlow = (e.domain === "geo" || e.domain === "project" || e.domain === "focus") && e.id !== "evening-digest";
    if (isSlow ? slowStale : fastStale) continue;
    activeExceptions.push(e);
  }
  activeExceptions.sort((a, b) => EXEC_RANK[b.severity] - EXEC_RANK[a.severity]);

  return {
    data: exec,
    fastStale,
    slowStale,
    fastAgeMin: fastAge !== null && Number.isFinite(fastAge) && fastAge >= 0 ? Math.floor(fastAge / 60) : null,
    slowAgeMin: slowAge !== null && Number.isFinite(slowAge) && slowAge >= 0 ? Math.floor(slowAge / 60) : null,
    effectiveStatus,
    effectiveOverall: execToOverall(effectiveStatus),
    activeExceptions,
  };
}

const OVERALL: Record<DailyViewOverall, { label: string; tone: DailyViewLineStatus }> = {
  ok: { label: "OK", tone: "ok" },
  attention: { label: "Внимание", tone: "waiting" },
  down: { label: "Сбой", tone: "down" },
  unknown: { label: "Неизвестно", tone: "unknown" },
};

function toneForExec(st: ExecStatus): DailyViewLineStatus {
  if (st === "down") return "down";
  if (st === "warn") return "waiting";
  if (st === "ok") return "ok";
  return "unknown";
}

function Pill({ tone, label }: { tone: DailyViewLineStatus; label: string }) {
  return <span className={`today-pill is-${tone}`}><span className="today-dot" aria-hidden="true" />{label}</span>;
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const ok = await copyText(command);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1500);
  };
  return <button type="button" className="today-copy" onClick={() => void copy()} title="Скопировать команду; Ovis сам ничего не отправляет">
    {copied ? "Скопировано" : <><span aria-hidden="true">⧉ </span><code>{command}</code></>}
  </button>;
}

function fmtPct(v: number | null | undefined): string {
  return !isFiniteNum(v) ? "?" : `${Math.round(v)}%`;
}

function chipTone(v: number | null | undefined, warnAt: number, downAt: number): DailyViewLineStatus {
  if (!isFiniteNum(v)) return "unknown";
  if (v >= downAt) return "down";
  if (v >= warnAt) return "waiting";
  return "ok";
}

function outcomeLabel(proj: ExecProjectRow): { text: string; unknown: boolean } {
  const o = proj.primary_outcome;
  if (!o || o.status !== "ok" || !isFiniteNum(o.value)) {
    return { text: `${o?.label || "Метрика"} ?`, unknown: true };
  }
  const num = Number.isInteger(o.value) ? String(o.value) : o.value.toFixed(1);
  return { text: o.unit ? `${num} ${o.unit}` : `${o.label}: ${num}`, unknown: false };
}

function geoPillLabel(geo: ExecutiveStateData["business_milestones"]["geo"]): string {
  const tot = geo.totals;
  const projects = isFiniteNum(tot.projects) ? String(Math.floor(tot.projects)) : "?";
  if (geo.status === "down") {
    const blk = isFiniteNum(tot.blocked) ? Math.floor(tot.blocked) : null;
    const p0 = isFiniteNum(tot.total_p0) ? String(Math.floor(tot.total_p0)) : "?";
    return blk !== null && blk > 0 ? `${blk}/${projects} BLK · ${p0} P0` : `FAIL · ${p0} P0`;
  }
  if (geo.status === "warn") {
    const deg = isFiniteNum(tot.degraded) ? Math.floor(tot.degraded) : null;
    const p1 = isFiniteNum(tot.total_p1) ? String(Math.floor(tot.total_p1)) : "?";
    return deg !== null && deg > 0 ? `${deg}/${projects} WARN · ${p1} P1` : `WARN · ${p1} P1`;
  }
  if (geo.status === "ok") {
    const passed = isFiniteNum(tot.passed) ? String(Math.floor(tot.passed)) : "?";
    return `${passed}/${projects} OK`;
  }
  return "?";
}

function ExecutiveBands({ evalExec }: { evalExec: EvaluatedExecutiveState }) {
  const { data, fastStale, slowStale, fastAgeMin, slowAgeMin, activeExceptions } = evalExec;
  const res = data.ops_health.resources;
  const fleet = data.fleet_and_risk;
  const bm = data.business_milestones;
  const geo = bm.geo;
  const primaryProjects = bm.projects.filter((p) => p.tier === "primary").slice(0, 6);
  const secondaryCount = bm.projects.length - primaryProjects.length;
  const flagshipSites = geo.sites.filter((s) => s.is_flagship).slice(0, 4);
  const shownSites = flagshipSites.length > 0 ? flagshipSites : geo.sites.slice(0, 4);
  const topExceptions = activeExceptions.filter((e) => e.severity === "down" || e.severity === "unknown").slice(0, 3);

  return <>
    {topExceptions.length > 0 && (
      <div className="today-band today-exc-band" aria-label="Сбои и неизвестные источники">
        <ul className="today-exc-list">
          {topExceptions.map((exc) => (
            <li key={`${exc.id}-${exc.label}`} className={`today-exc-item is-${toneForExec(exc.severity)}`}>
              <span className="today-exc-tag">{exc.label}</span>
              <span className="today-exc-text">{exc.text}</span>
            </li>
          ))}
        </ul>
      </div>
    )}

    {/* Band 1b: VPS Ops Resources + Fleet & Risk */}
    <div className="today-band" aria-label="VPS и флот">
      <div className="today-band-head">
        <span className="today-band-label">VPS и флот</span>
        {fastStale
          ? <Pill tone="unknown" label={`? stale ${fastAgeMin ?? "?"}м`} />
          : <span className="today-band-meta">
              {fleet.herdr_ok && isFiniteNum(fleet.agents_working) && isFiniteNum(fleet.agents_total)
                ? `${Math.floor(fleet.agents_working)}⚡ / ${Math.floor(fleet.agents_total)} агентов`
                : "○ ? флот"}
            </span>}
      </div>
      {fastStale ? (
        <div className="today-band-empty">○ ? Быстрая телеметрия устарела ({fastAgeMin ?? "?"}м)</div>
      ) : (
        <div className="today-chips">
          {res.status === "down" && chipTone(res.disk_root_pct, 90, 95) === "ok" && chipTone(res.ram_used_pct, 88, 95) === "ok" && chipTone(res.swap_used_pct, 80, 95) === "ok" && chipTone(res.psi_mem_full_avg60, 10, 35) === "ok" && (
            <span className="today-chip is-down">VPS Сбой</span>
          )}
          <span className={`today-chip is-${res.status === "unknown" ? "unknown" : chipTone(res.disk_root_pct, 90, 95)}`} title={res.status !== "unknown" && isFiniteNum(res.disk_root_free_gb) ? `Свободно ${res.disk_root_free_gb} GB` : "Нет данных"}>
            Диск {res.status === "unknown" ? "?" : fmtPct(res.disk_root_pct)}
          </span>
          <span className={`today-chip is-${res.status === "unknown" ? "unknown" : chipTone(res.ram_used_pct, 88, 95)}`} title={res.status !== "unknown" && isFiniteNum(res.ram_avail_gb) ? `Доступно ${res.ram_avail_gb} GB` : "Нет данных"}>
            RAM {res.status === "unknown" ? "?" : fmtPct(res.ram_used_pct)}
          </span>
          <span className={`today-chip is-${res.status === "unknown" ? "unknown" : chipTone(res.swap_used_pct, 80, 95)}`} title={res.status !== "unknown" && isFiniteNum(res.swap_used_gb) ? `Swap ${res.swap_used_gb} GB` : "Нет данных"}>
            Swap {res.status === "unknown" ? "?" : fmtPct(res.swap_used_pct)}
          </span>
          <span className={`today-chip is-${res.status === "unknown" ? "unknown" : chipTone(res.psi_mem_full_avg60, 10, 35)}`} title="Memory PSI full avg60">
            PSI {res.status !== "unknown" && isFiniteNum(res.psi_mem_full_avg60) ? `${res.psi_mem_full_avg60.toFixed(1)}%` : "?"}
          </span>
          {isFiniteNum(fleet.agents_blocked) && fleet.agents_blocked > 0 && (
            <span className="today-chip is-waiting">»{Math.floor(fleet.agents_blocked)} ждут</span>
          )}
          {fleet.engine_queue.status !== "ok" && (
            <span className={`today-chip is-${toneForExec(fleet.engine_queue.status)}`} title={fleet.engine_queue.detail}>
              Queue: {fleet.engine_queue.status === "unknown" ? "?" : fleet.engine_queue.blocked_issues.length > 0 ? `${fleet.engine_queue.blocked_issues.length} blk` : fleet.engine_queue.phase}
            </span>
          )}
          {!slowStale && fleet.focus_leak.status === "warn" && (
            <span className="today-chip is-waiting" title={fleet.focus_leak.summary}>
              ⚠ Фокус {isFiniteNum(fleet.focus_leak.off_window_leak_min) ? `${Math.floor(fleet.focus_leak.off_window_leak_min)}м` : "?"}
            </span>
          )}
          {!slowStale && fleet.focus_leak.status === "unknown" && (
            <span className="today-chip is-unknown" title={fleet.focus_leak.summary || "Нет данных фокуса"}>
              ○ Фокус ?
            </span>
          )}
        </div>
      )}
    </div>

    {/* Band 2: Business Milestones (Earned-Value %M / %E) */}
    <div className="today-band" aria-label="Портфель проектов">
      <div className="today-band-head">
        <span className="today-band-label">Портфель{secondaryCount > 0 ? ` (+${secondaryCount})` : ""}</span>
        {slowStale
          ? <Pill tone="unknown" label={`? stale ${slowAgeMin ?? "?"}м`} />
          : <span className="today-band-meta">M = вехи · E = задачи</span>}
      </div>
      {slowStale || primaryProjects.length === 0 ? (
        <div className="today-band-empty">○ ? Нет свежих данных по вехам проектов</div>
      ) : (
        <ul className="exec-proj-list">
          {primaryProjects.map((proj) => {
            const validMethod = proj.progress_method === "milestone_weighted" || proj.progress_method === "effort_weighted";
            const pct = validMethod && isFiniteNum(proj.progress_pct) ? proj.progress_pct : null;
            const methodTag = proj.progress_method === "milestone_weighted" ? "M" : proj.progress_method === "effort_weighted" ? "E" : "?";
            const out = outcomeLabel(proj);
            const barWidth = pct !== null ? Math.max(0, Math.min(100, pct)) : 0;
            return <li key={proj.key} className={`exec-proj-row is-${toneForExec(proj.status)}`} title={proj.top_blocker ?? proj.primary_outcome?.reason ?? proj.name}>
              <div className="exec-proj-main">
                <span className="exec-proj-name">{proj.name}</span>
                <span className={`exec-bar${pct === null ? " is-unknown" : ""}`} aria-hidden="true">
                  {pct !== null && <span className="exec-bar-fill" style={{ width: `${barWidth}%` }} />}
                </span>
                <span className="exec-proj-pct">{pct !== null ? `${Math.round(pct)}%` : "?"}<em>{methodTag}</em></span>
                <span className="exec-proj-agents">
                  {!fastStale && isFiniteNum(proj.agents_working) && proj.agents_working > 0 ? <span className="exec-working">{Math.floor(proj.agents_working)}⚡</span> : null}
                  {isFiniteNum(proj.waiting_for_founder) && proj.waiting_for_founder > 0 ? <span className="exec-waiting">»{Math.floor(proj.waiting_for_founder)}</span> : null}
                </span>
              </div>
              <div className="exec-proj-sub">
                <span className={`exec-outcome${out.unknown ? " is-unknown" : ""}`}>{out.text}</span>
                {proj.top_blocker && <span className="exec-blocker">{proj.top_blocker}</span>}
              </div>
            </li>;
          })}
        </ul>
      )}
    </div>

    {/* Band 3: GEO Funnel (:8788 summary) */}
    <div className="today-band" aria-label="GEO сайты">
      <div className="today-band-head">
        <span className="today-band-label">GEO (:8788)</span>
        {slowStale || geo.status === "unknown" ? (
          <Pill tone="unknown" label="?" />
        ) : (
          <Pill tone={toneForExec(geo.status)} label={geoPillLabel(geo)} />
        )}
      </div>
      {slowStale ? (
        <div className="today-band-empty">○ ? GEO телеметрия устарела ({slowAgeMin ?? "?"}м)</div>
      ) : geo.status === "unknown" || shownSites.length === 0 ? (
        <div className="today-band-empty">○ ? {geo.broken_reason ?? "GEO-дашборд недоступен"}</div>
      ) : (
        <div className="today-chips">
          {shownSites.map((site) => {
            const stTone: DailyViewLineStatus = site.status === "BLOCKED" ? "down" : site.status === "DEGRADED" ? "waiting" : site.status === "PASS" ? "ok" : "unknown";
            const shortId = site.id.replace(/\.shop$|-motors$/, "");
            return <span key={site.id} className={`today-chip is-${stTone}`} title={site.top_issue ?? site.domain}>
              {shortId} {isFiniteNum(site.health_score) ? Math.round(site.health_score) : "?"}
              {isFiniteNum(site.p0_count) && site.p0_count > 0 ? ` · ${Math.floor(site.p0_count)}P0` : ""}
            </span>;
          })}
        </div>
      )}
    </div>
  </>;
}

export function TodayBlock({
  data,
  executive,
  detailsOpen,
  onToggleDetails,
  nowMs = Date.now(),
}: {
  data: DailyViewData | undefined;
  executive?: ExecutiveStateData;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  nowMs?: number;
}) {
  const view = dailyViewShown(data, nowMs);
  const evalExec = executiveStateShown(executive, nowMs);
  const mergedOverallKey = evalExec ? mergeOverall(view.overall, evalExec.effectiveOverall) : view.overall;
  const overall = OVERALL[mergedOverallKey] ?? OVERALL.unknown;
  const time = !isFiniteNum(view.generated_at) ? null
    : new Date(view.generated_at * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const { action } = view;
  const headerAgents = evalExec && !evalExec.fastStale && evalExec.data.fleet_and_risk.herdr_ok
    && isFiniteNum(evalExec.data.fleet_and_risk.agents_working)
    ? `${Math.floor(evalExec.data.fleet_and_risk.agents_working)}⚡`
    : null;

  return <section className="today-card" aria-label="Сегодня">
    <div className="today-head">
      <span className="today-title">
        Сегодня{time && <span className="today-time">{time}</span>}
        {headerAgents && <span className="today-head-agents" title="Работающих агентов herdr">{headerAgents}</span>}
      </span>
      <Pill tone={overall.tone} label={overall.label} />
    </div>
    <ul className="today-lines">
      {view.lines.map((line) => {
        const pillTone: DailyViewLineStatus = line.id === "tip" && line.status === "ok" && (line.badge === "Обход" || line.badge === "Утечка")
          ? "waiting"
          : line.status;
        return <li key={line.id} className="today-line">
          <span className="today-text"><b>{line.label}</b>{line.text}</span>
          {/* an unknown line never wears the CLI's badge: "?" only */}
          <Pill tone={pillTone} label={line.status === "unknown" ? "?" : line.badge} />
        </li>;
      })}
    </ul>
    {evalExec && <ExecutiveBands evalExec={evalExec} />}
    {action.kind !== "none" && action.text && <div className="today-action">
      <div className="today-action-row">
        <span className="today-action-text">{action.text}</span>
        {action.command && <CopyCommand command={action.command} />}
      </div>
      {action.draft_preview && <details className="today-draft">
        <summary>Черновик</summary>
        <p>{action.draft_preview}</p>
      </details>}
    </div>}
    <button type="button" className="today-more" aria-expanded={detailsOpen} aria-controls="pd-details" onClick={onToggleDetails}>
      {detailsOpen ? "Скрыть ▴" : "Подробнее ▾"}
    </button>
  </section>;
}
