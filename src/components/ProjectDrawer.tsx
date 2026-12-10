import { memo, useEffect, useMemo, useState } from "react";
import type { BoardProject, BoardTask, BoardTaskStatus, ProjectBoardData } from "../../shared/project-board.ts";
import type { AgentStatus, HerdrPane, PlanSummary } from "../../shared/protocol.ts";
import { agentsByIssue, plansByIssue, projectStats, taskPercent, waitsForUser } from "../lib/projectBoard.ts";
import { useSteppedPercent } from "../lib/useSteppedPercent.ts";
import { Bar } from "./DrawerBar.tsx";
import { StatusSections } from "./StatusSections.tsx";
import { TodayBlock } from "./TodayBlock.tsx";
import { EveningDigestBlock } from "./EveningDigestBlock.tsx";
import "./ProjectDrawer.css";

/*
 * The project drawer (NIK-707): a text panel on the left of the chat, one line per Linear project,
 * a click opens its task rows, as in the picked prototype (~/ui-picks/ovis/2026-11-18-project-drawer/proto-2.html,
 * 18 Nov 2026). The labels are Russian on purpose: the user reads this board in Russian, it is not
 * part of the translated UI. Rows follow a terminal table, like Claude Code's and Codex's task lists.
 */

const LABEL: Record<BoardTaskStatus, string> = { approve: "Одобр", decide: "Решить", wait: "Ждёт", doing: "Doing", blocked: "Блок" };
const AGENT_TITLE: Partial<Record<AgentStatus, string>> = { working: "агент работает", blocked: "агент ждёт ответа", done: "агент закончил", idle: "агент свободен" };

function AgentDot({ status }: { status: AgentStatus | undefined }) {
  if (status === undefined) return <span className="pd-agent"> </span>;
  return <span className={`pd-agent is-${status}`} title={AGENT_TITLE[status] ?? status}>{status === "working" || status === "blocked" ? "●" : "○"}</span>;
}

function TaskRow({ task, agent, plan }: { task: BoardTask; agent: AgentStatus | undefined; plan: PlanSummary | undefined }) {
  const percent = useSteppedPercent(taskPercent(task, plan));
  return <div className={`pd-row is-${task.status}`} title={`${task.key} ${task.title} · DoD ${task.checked}/${task.total}${plan && plan.total > 0 ? ` · план ${plan.done}/${plan.total}` : ""}`}>
    <span className="pd-me">{waitsForUser(task) ? "»" : " "}</span>
    <AgentDot status={agent} />
    <span className="pd-key">{task.key}</span>
    <span className="pd-title">{task.title}</span>
    <span className="pd-status">{LABEL[task.status]}</span>
    <Bar percent={percent} />
    <span className="pd-pct" role="progressbar" aria-label={`${task.key} ${task.title}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>{percent}%</span>
  </div>;
}

function SummaryRow({ text, status, percent }: { text: string; status: "done" | "next"; percent: number }) {
  return <div className={`pd-row is-${status}`}>
    <span className="pd-me"> </span><span className="pd-agent"> </span>
    <span className="pd-wide">{text}</span>
    <span className="pd-status">{status === "done" ? "Done" : "Next"}</span>
    <Bar percent={percent} />
    <span className="pd-pct">{percent}%</span>
  </div>;
}

function Project({ project, index, open, onToggle, agents, plans }: { project: BoardProject; index: number; open: boolean; onToggle: () => void; agents: Map<string, AgentStatus>; plans: ReadonlyMap<string, PlanSummary> }) {
  const stats = projectStats(project, plans);
  const percent = useSteppedPercent(stats.percent);
  const working = project.tasks.filter((task) => agents.get(task.key) === "working").length;
  const id = `pd-kids-${index}`;
  return <>
    <button type="button" className="pd-sum" aria-expanded={open} aria-controls={id} onClick={onToggle}
      title={`${stats.waiting} ждут тебя · ${working} агентов работают`}>
      <span className="pd-caret">{open ? "▾" : "▸"}</span>
      <span className="pd-name">{project.name}</span>
      <span className="pd-count">{stats.count}</span>
      <Bar percent={percent} />
      <span className="pd-pct">{percent}%</span>
      <span className="pd-waiting">{stats.waiting ? `»${stats.waiting}` : ""}</span>
      <span className="pd-working">{working ? `●${working}` : ""}</span>
    </button>
    {open && <div className="pd-kids" id={id}>
      {project.tasks.map((task) => <TaskRow key={task.key} task={task} agent={agents.get(task.key)} plan={plans.get(task.key)} />)}
      {project.done.length > 0 && <SummaryRow status="done" percent={100}
        text={project.done.length === 1 ? `${project.done[0]!.key} ${project.done[0]!.title}` : `Готово за 2 дня (${project.done.length})`} />}
      {project.next.count > 0 && <SummaryRow status="next" percent={0}
        text={`${project.next.keys.join("…")} (${project.next.count})`} />}
    </div>}
  </>;
}

export function boardWaiting(data: ProjectBoardData): number {
  return (data.projects ?? []).reduce((sum, project) => sum + project.tasks.filter(waitsForUser).length, 0);
}

export function ProjectDrawerToggle({ open, waiting, onToggle }: { open: boolean; waiting: number; onToggle: () => void }) {
  return <button type="button" className="pd-toggle" aria-expanded={open} aria-controls="project-drawer"
    title="Проекты (Ctrl+J)" onClick={onToggle}>
    <span aria-hidden="true">▤</span><span className="pd-toggle-label">Проекты</span>{waiting > 0 && <span className="pd-toggle-count">»{waiting}</span>}<kbd>Ctrl J</kbd>
  </button>;
}

/**
 * Ctrl+J (⌘J on a Mac) opens and closes the drawer, by the physical key so a Russian layout works
 * too. Inside a terminal Ctrl+J stays a line feed (Claude Code's newline, a shell's Enter): the
 * key is left to xterm there. Esc closes the drawer only when focus is in it, or on a phone where it
 * covers the chat; elsewhere Esc stays the agent's interrupt and the dialogs' close key.
 */
export function useProjectDrawerKeys(enabled: boolean, open: boolean, setOpen: (open: boolean) => void): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === "KeyJ") {
        if (target?.closest(".xterm")) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(!open);
      } else if (open && event.key === "Escape" && (target?.closest("#project-drawer")
        // on a phone, but not under a dialog or the palette: their Esc is theirs
        || window.matchMedia("(max-width: 768px)").matches && !document.querySelector("dialog[open], [aria-modal='true']"))) {
        event.stopPropagation();
        setOpen(false);
        document.querySelector<HTMLElement>(".pd-toggle")?.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [enabled, open, setOpen]);
}

export const ProjectDrawer = memo(function ProjectDrawer({ open, data, panes, panesKnown, onClose }: { open: boolean; data: ProjectBoardData; panes: readonly HerdrPane[]; panesKnown: boolean; onClose: () => void }) {
  const projects = data.projects ?? [];
  const agents = useMemo(() => agentsByIssue(panes, projects), [panes, projects]);
  const plans = useMemo(() => plansByIssue(panes, projects), [panes, projects]);
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  // NIK-853: the drawer opens on the 3-line "Сегодня" block; the status sections wait behind "Подробнее"
  const [detailsOpen, setDetailsOpen] = useState(false);
  // the first project starts open, as in the prototype
  const shown = expanded ?? new Set(projects.slice(0, 1).map((project) => project.name));
  const toggle = (name: string) => {
    const next = new Set(shown);
    if (!next.delete(name)) next.add(name);
    setExpanded(next);
  };
  const checked = data.checkedAt ? new Date(data.checkedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : null;
  const statusAt = data.status?.generated_at ? new Date(data.status.generated_at * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : null;
  return <>
    <aside id="project-drawer" className={`project-drawer${open ? " is-open" : ""}`} aria-label="Проекты" aria-hidden={!open} inert={!open}>
      <div className="pd-inner">
        <div className="pd-head">
          <span className="pd-heading">Проекты</span>
          <span className="pd-checked">{checked ? `Linear, ${checked}` : "загрузка…"}{data.stale ? " · нет связи, старые данные" : ""}{` · статус ${statusAt ?? "?"}`}</span>
          <button type="button" className="pd-close" aria-label="Закрыть" onClick={onClose}>✕</button>
        </div>
        <div className="pd-body">
          <TodayBlock
            data={data.dailyView}
            executive={data.executiveState}
            detailsOpen={detailsOpen}
            onToggleDetails={() => setDetailsOpen((value) => !value)}
          />
          <EveningDigestBlock data={data.eveningDigest} />
          {detailsOpen && <div id="pd-details">
            <StatusSections data={data.status} panes={panes} panesKnown={panesKnown} />
            {projects.map((project, index) => <Project key={project.name} index={index} project={project} agents={agents} plans={plans}
              open={shown.has(project.name)} onToggle={() => toggle(project.name)} />)}
            <p className="pd-legend">» ждёт тебя · Одобр — нужно одобрение · Решить — нужно решение · Блок — ждём внешнее · ● агент работает · ○ агент ждёт · полоска = пункты DoD + текущий план · Работы: ● идёт, ○ стоит 30 мин, ? нет данных · Серверы: ток/с между двумя проверками</p>
          </div>}
        </div>
      </div>
    </aside>
    <div className={`pd-scrim${open ? " is-open" : ""}`} aria-hidden="true" onClick={onClose} />
  </>;
});
