import { Fragment, useState } from "react";
import type { StatusBoardData, StatusGpuState, StatusJob, StatusJobState } from "../../shared/project-board.ts";
import type { AgentStatus, HerdrPane } from "../../shared/protocol.ts";
import { agentRows, engineDetail, gpuDetail, healthStale, healthTone, jobDetail, statusStale, UNKNOWN_STATUS_BOARD } from "../lib/statusBoard.ts";
import { Bar } from "./DrawerBar.tsx";

/*
 * The status part of the project drawer (NIK-834, 3 Dec 2026): running jobs, agents, the GEO engine and the GPU
 * servers, above the projects. Same rows as the projects (plain terminal rows;
 * he rejected dashboard widgets), so no new visual element. Data: the status-alerts snapshot through
 * /api/project-board; agents straight from the live herdr panes. A section whose probe failed says so ("нет
 * данных"), it never looks empty.
 */

const JOB_LABEL: Record<StatusJobState, string> = { running: "Идёт", stalled: "Стоит", unknown: "?", done: "Готово" };
const JOB_TONE: Record<StatusJobState, string> = { running: "working", stalled: "blocked", unknown: "unknown", done: "done" };
const GPU_LABEL: Record<StatusGpuState, string> = { up: "Up", down: "Down", unknown: "?" };
const AGENT_LABEL: Partial<Record<AgentStatus, string>> = { working: "Doing", blocked: "Ждёт" };

function Head({ name, count, open, onToggle, waiting = 0, working = 0, id }: { name: string; count: string; open: boolean; onToggle: () => void; waiting?: number; working?: number; id: string }) {
  return <button type="button" className="pd-sum" aria-expanded={open} aria-controls={id} onClick={onToggle}>
    <span className="pd-caret">{open ? "▾" : "▸"}</span>
    <span className="pd-name">{name}</span>
    <span className="pd-count">{count}</span>
    <span /><span />
    <span className="pd-waiting">{waiting ? `»${waiting}` : ""}</span>
    <span className="pd-working">{working ? `●${working}` : ""}</span>
  </button>;
}

function Note({ text, tone = "" }: { text: string; tone?: string }) {
  return <div className={`pd-row is-note${tone ? ` is-${tone}` : ""}`}>
    <span className="pd-me"> </span><span className="pd-agent">{tone === "unknown" ? "?" : " "}</span>
    <span className="pd-detail">{text}</span>
  </div>;
}

function Detail({ text }: { text: string }) {
  return <div className="pd-row is-note"><span className="pd-me"> </span><span className="pd-agent"> </span><span className="pd-detail">{text}</span></div>;
}

function JobRows({ job, now }: { job: StatusJob; now: number }) {
  const percent = job.percent === null ? null : Math.floor(job.percent);
  return <>
    <div className={`pd-row is-${job.state}`} title={`${job.issue} ${job.issue_title ?? ""} · ${job.id}`}>
      <span className="pd-me"> </span>
      <span className={`pd-agent is-${JOB_TONE[job.state]}`}>{job.state === "unknown" ? "?" : job.state === "stalled" ? "○" : "●"}</span>
      <span className="pd-key">{job.issue}</span>
      <span className="pd-title">{job.issue_title ?? job.name}</span>
      <span className="pd-status">{JOB_LABEL[job.state]}</span>
      {percent === null ? <span /> : <Bar percent={percent} />}
      <span className="pd-pct">{percent === null ? "" : `${percent}%`}</span>
    </div>
    <Detail text={jobDetail(job, now)} />
  </>;
}

/**
 * panesKnown: false while this page has no herdr snapshot or its machine is not connected (the machine link, not the
 * terminal socket: no attached terminal is not "no data"); an empty pane list then means "no data", not "no agents".
 */
export function StatusSections({ data, panes, panesKnown }: { data: StatusBoardData | undefined; panes: readonly HerdrPane[]; panesKnown: boolean }) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const now = Date.now();
  // An old snapshot (the timer stopped) is shown as unknown everywhere, not as a green "Up" from an hour ago (review, 3 Dec 2026).
  const stale = data !== undefined && data.status === "ok" && statusStale(data, now);
  const status = data === undefined || stale ? UNKNOWN_STATUS_BOARD : data;
  const toggle = (name: string) => setClosed((before) => {
    const next = new Set(before);
    if (!next.delete(name)) next.add(name);
    return next;
  });
  const open = (name: string) => !closed.has(name);
  const agents = agentRows(panes);
  const jobs = status.jobs;
  const stalled = jobs.rows.filter((job) => job.state === "stalled").length;
  const blocked = agents.active.filter((agent) => agent.status === "blocked").length;
  const down = status.gpu.rows.filter((gpu) => gpu.state === "down").length;
  const health = healthStale(status.health, now) ? UNKNOWN_STATUS_BOARD.health : status.health;
  const healthBad = health.rows.filter((check) => check.status !== "ok");
  return <div className="pd-status-block">
    {stale && <Note tone="stalled" text="данные статуса старые: таймер status-alerts не пишет (systemctl --user status status-alerts.timer)" />}
    <Head id="pd-st-jobs" name="Работы" count={jobs.status === "ok" ? String(jobs.rows.length) : "?"} open={open("jobs")} onToggle={() => toggle("jobs")}
      working={jobs.rows.filter((job) => job.state === "running").length} waiting={0} />
    {open("jobs") && <div className="pd-kids" id="pd-st-jobs">
      {jobs.status !== "ok" ? <Note tone="unknown" text="нет данных (status-alerts не ответил)" />
        : jobs.rows.length === 0 ? <Note text="сейчас ни одна работа foreman не идёт" />
        : jobs.rows.map((job) => <JobRows key={job.id} job={job} now={now} />)}
      {stalled > 0 && <Note tone="stalled" text={`○ стоит = счёт не растёт 30 мин (${stalled})`} />}
      {jobs.hidden_stale ? <Note text={`скрыто ${jobs.hidden_stale} старых записей foreman: их worktree удалён`} /> : null}
    </div>}
    <Head id="pd-st-agents" name="Агенты" count={panesKnown ? String(agents.active.length) : "?"} open={open("agents")} onToggle={() => toggle("agents")}
      waiting={panesKnown ? blocked : 0} working={panesKnown ? agents.active.length - blocked : 0} />
    {open("agents") && !panesKnown && <div className="pd-kids" id="pd-st-agents"><Note tone="unknown" text="нет данных: нет связи с herdr" /></div>}
    {open("agents") && panesKnown && <div className="pd-kids" id="pd-st-agents">
      {agents.active.map((agent) => <div key={agent.paneId} className={`pd-row is-${agent.status === "blocked" ? "wait" : "doing"}`} title={`${agent.title} (${agent.agent})`}>
        <span className="pd-me">{agent.status === "blocked" ? "»" : " "}</span>
        <span className={`pd-agent is-${agent.status}`}>●</span>
        <span className="pd-key">{agent.key ?? agent.agent}</span>
        <span className="pd-title">{agent.key ? agent.title.replace(agent.key, "").trim() : agent.title}</span>
        <span className="pd-status">{AGENT_LABEL[agent.status]}</span>
        <span /><span className="pd-pct" />
      </div>)}
      <Note text={agents.active.length ? `ещё ${agents.resting}: закончили или свободны` : `нет работающих агентов · ${agents.resting} свободны`} />
    </div>}
    <Head id="pd-st-engine" name="GEO engine" count={status.engine.status === "ok" ? String(status.engine.rows.length) : "?"} open={open("engine")} onToggle={() => toggle("engine")}
      waiting={0} working={status.engine.rows.filter((unit) => unit.state === "running").length} />
    {open("engine") && <div className="pd-kids" id="pd-st-engine">
      {status.engine.status !== "ok" ? <Note tone="unknown" text="нет данных" />
        : status.engine.rows.map((unit) => <Fragment key={unit.name}><div className={`pd-row is-${unit.state === "failed" ? "failed" : unit.state === "running" ? "running" : "next"}`}>
          <span className="pd-me"> </span>
          <span className={`pd-agent is-${unit.state === "failed" ? "blocked" : unit.state === "running" ? "working" : "idle"}`}>{unit.state === "unknown" ? "?" : unit.state === "failed" ? "○" : "●"}</span>
          <span className="pd-key">GEO</span>
          <span className="pd-title">{unit.name.replace(/\.service$/, "")}</span>
          <span className="pd-status">{unit.state === "failed" ? "Сбой" : unit.state === "running" ? "Идёт" : unit.state === "idle" ? "OK" : "?"}</span>
          <span /><span className="pd-pct" />
        </div><Detail text={engineDetail(unit)} /></Fragment>)}
    </div>}
    <Head id="pd-st-gpu" name="Серверы GPU" count={status.gpu.status === "ok" ? String(status.gpu.rows.length) : "?"} open={open("gpu")} onToggle={() => toggle("gpu")}
      waiting={0} working={status.gpu.rows.filter((gpu) => gpu.state === "up").length} />
    {open("gpu") && <div className="pd-kids" id="pd-st-gpu">
      {status.gpu.status !== "ok" ? <Note tone="unknown" text="нет данных" />
        : status.gpu.rows.map((gpu) => <Fragment key={gpu.name}><div className={`pd-row is-${gpu.state}`} title={gpu.detail ?? gpu.name}>
          <span className="pd-me"> </span>
          <span className={`pd-agent is-${gpu.state === "up" ? "working" : gpu.state === "down" ? "blocked" : "idle"}`}>{gpu.state === "unknown" ? "?" : gpu.state === "down" ? "○" : "●"}</span>
          <span className="pd-key">{gpu.name.replace(/^Spark /, "")}</span>
          <span className="pd-title">{gpu.model ?? (gpu.state === "down" ? "модель не отвечает" : "модель ?")}</span>
          <span className="pd-status">{GPU_LABEL[gpu.state]}</span>
          <span /><span className="pd-pct" />
        </div><Detail text={gpuDetail(gpu)} /></Fragment>)}
      {down > 0 && <Note tone="stalled" text="Down = модель не отвечает через туннель (spark-model status)" />}
    </div>}
    {/* NIK-851: one line, one dot per check (● ok, ○ down, ? unknown); only the checks that are not ok get a detail row */}
    <Head id="pd-st-health" name="Связь и квоты" count={health.status === "ok" ? `${health.rows.length - healthBad.length}/${health.rows.length}` : "?"}
      open={open("health")} onToggle={() => toggle("health")} waiting={0} working={0} />
    {open("health") && <div className="pd-kids" id="pd-st-health">
      {health.status !== "ok" ? <Note tone="unknown" text="нет данных (systemctl --user status health-watch.timer)" />
        : <div className={`pd-row is-note is-${healthBad.some((check) => check.status === "down") ? "down" : "up"}`} title={health.rows.map((check) => `${check.name}: ${check.status} ${check.text}`).join("\n")}>
          <span className="pd-me"> </span><span className="pd-agent"> </span>
          <span className="pd-detail">{health.rows.map((check, i) => <Fragment key={`${i}-${check.name}`}><span className="pd-health">
            <span className={`pd-agent is-${healthTone(check.status)}`}>{check.status === "unknown" ? "?" : check.status === "down" ? "○" : "●"}</span>{` ${check.name.replace(/^(proxy|quota|tailscale) /, "")}`}
          </span>{" "}</Fragment>)}</span>
        </div>}
      {health.status === "ok" && healthBad.map((check, i) => <Detail key={`b-${i}-${check.name}`} text={`${check.name}: ${check.status === "down" ? "не работает" : "?"} · ${check.text}`} />)}
      {health.status === "ok" && health.rows.filter((check) => check.fixed).map((check, i) => <Detail key={`f-${i}-${check.name}`} text={`${check.name}: исправлено сам (${check.fixed})`} />)}
    </div>}
  </div>;
}
