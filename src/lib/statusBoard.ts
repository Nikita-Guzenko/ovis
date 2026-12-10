import { UNKNOWN_STATUS_BOARD, type StatusBoardData, type StatusEngineUnit, type StatusGpu, type StatusHealthState, type StatusJob } from "../../shared/project-board.ts";
import type { AgentStatus, HerdrPane } from "../../shared/protocol.ts";

/** status-alerts.timer writes every 2 minutes: an older snapshot means the timer stopped (NIK-834, 3 Dec 2026). */
export const STATUS_STALE_SECONDS = 600;

export { UNKNOWN_STATUS_BOARD };

export function statusStale(data: StatusBoardData, nowMs: number): boolean {
  return data.status !== "ok" || data.generated_at === null || nowMs / 1000 - data.generated_at > STATUS_STALE_SECONDS;
}

const ru = (value: number): string => value.toLocaleString("ru-RU", { maximumFractionDigits: Math.abs(value) < 10 ? 1 : 0 });

export function duration(hours: number): string {
  const minutes = Math.max(0, Math.round(hours * 60));
  if (minutes < 60) return `${minutes} мин`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""}`;
  return `${Math.floor(minutes / 1440)} д ${Math.floor(minutes % 1440 / 60)} ч`;
}

export function ago(epochSeconds: number, nowMs: number): string {
  const seconds = nowMs / 1000 - epochSeconds;
  return seconds < 60 ? "только что" : `${duration(seconds / 3600)} назад`;
}

/** The job's second line: step, count, speed, ETA, last movement; "?" wherever the probe had no answer. */
export function jobDetail(job: StatusJob, nowMs: number): string {
  const count = job.value === null ? "счёт ?" : job.target ? `${ru(job.value)} из ${ru(job.target)}` : `счёт ${ru(job.value)}`;
  const rate = job.rate_per_hour === null ? "скорость ?" : `${ru(job.rate_per_hour)}/ч`;
  const eta = job.state === "done" ? "готово" : job.eta_hours === null ? "ETA ?" : `ETA ${duration(job.eta_hours)}`;
  const moved = job.moved_at !== null ? `рост ${ago(job.moved_at, nowMs)}`
    : job.value_since !== null ? `без роста ${duration((nowMs / 1000 - job.value_since) / 3600)}` : "рост ?";
  // foreman names a single-step job after its issue: "шаг GEO-400" would only repeat the key
  return [...job.name && job.name !== job.issue ? [`шаг ${job.name}`] : [], count, rate, eta, moved].join(" · ");
}

/** The server's second line; the model name is the row's title. */
export function gpuDetail(gpu: StatusGpu): string {
  if (gpu.state === "unknown") return `нет данных${gpu.detail ? ` (${gpu.detail})` : ""}`;
  if (gpu.state === "down") return gpu.detail ?? "модель не отвечает";
  const requests = gpu.running === null ? "запросы ?" : `запросов ${ru(gpu.running)}${gpu.waiting ? ` + ${ru(gpu.waiting)} ждут` : ""}`;
  const speed = gpu.tokens_per_second === null ? "ток/с ?" : `${ru(gpu.tokens_per_second)} ток/с`;
  return `${requests} · ${speed}`;
}

const clock = (epochSeconds: number): string => new Date(epochSeconds * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

/** The engine unit's second line; the unit name is the row's title. */
export function engineDetail(unit: StatusEngineUnit): string {
  const since = unit.since !== null ? ` с ${clock(unit.since)}` : "";
  if (unit.state === "failed") return `сбой${since}${unit.exit_status && unit.exit_status !== "0" ? `, код ${unit.exit_status}` : ""} · journalctl --user -u ${unit.name}`;
  if (unit.state === "running") return `идёт${since}`;
  if (unit.state === "idle") return `ждёт таймер, последний конец${since}`;
  return unit.state === "missing" ? "unit не найден" : "нет данных";
}

export interface AgentRow { paneId: string; title: string; agent: string; status: AgentStatus; key: string | null }

const KEY = /\b[A-Z]{2,5}-\d+\b/;

/** Agent panes that work or wait for an answer, waiting first; the rest are only counted. */
export function agentRows(panes: readonly HerdrPane[]): { active: AgentRow[]; resting: number } {
  const active: AgentRow[] = [];
  let resting = 0;
  for (const pane of panes) {
    if (!pane.agent) continue;
    if (pane.agent_status !== "working" && pane.agent_status !== "blocked") {
      resting += 1;
      continue;
    }
    const title = pane.label || pane.terminal_title_stripped || pane.title || pane.cwd || pane.pane_id;
    active.push({ paneId: pane.pane_id, title, agent: pane.agent, status: pane.agent_status, key: KEY.exec(title)?.[0] ?? null });
  }
  active.sort((a, b) => Number(b.status === "blocked") - Number(a.status === "blocked") || a.title.localeCompare(b.title));
  return { active, resting };
}

/** health-watch runs every 10 min; older than 25 min (two missed runs) or dated > 1 min ahead = unknown (NIK-851). */
export const HEALTH_MAX_AGE_SECONDS = 25 * 60;

export function healthStale(health: StatusBoardData["health"], nowMs: number): boolean {
  if (health.generated_at === null) return true;
  const age = nowMs / 1000 - health.generated_at;
  return age > HEALTH_MAX_AGE_SECONDS || age < -60;
}

/** health-watch check → the drawer's dot colour (NIK-851): ok green ("done"; "working" is blue), down red, unknown dim. */
export function healthTone(state: StatusHealthState): string {
  return state === "ok" ? "done" : state === "down" ? "blocked" : "idle";
}
