import { useEffect, useId, useState } from "react";
import { ChartNoAxesCombined, Check, ChevronDown, Circle, LoaderCircle } from "lucide-react";
import type { PlanStep, PlanSummary } from "../../shared/protocol.ts";
import { fetchPanePlan } from "../lib/api.ts";
import { goalPercent, goalSelection, planPercent } from "../lib/goalProgress.ts";
import { useGoalProgress } from "../lib/useGoalProgress.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { useSettings } from "../lib/settings.ts";
import { useT } from "../lib/i18n.ts";
import "./ProgressStrip.css";

function Meter({ label, caption, value, detail, empty, stale = false }: { label: string; caption?: string; value: number | null; detail: string; empty: string; stale?: boolean }) {
  const t = useT();
  return <div className="progress-meter" title={detail}>
    <span className="progress-meter-name">{caption ?? label}</span>
    <div className="progress-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={value ?? undefined} aria-valuetext={value === null ? empty : `${value}% · ${detail}${stale ? ` · ${t("Stale")}` : ""}`}>
      {value !== null && <span className="progress-fill" style={{ width: `${value}%` }} />}
    </div>
    <span className="progress-meter-value">{value === null ? empty : `${value}%`}{stale && value !== null ? "*" : ""}</span>
  </div>;
}

export function ProgressToggle({ floating = false }: { floating?: boolean }) {
  const t = useT();
  const { settings, update } = useSettings();
  if (!settings.showAgentProgress && !settings.showGoalProgress) return null;
  return <button type="button" className={`icon-button ${floating ? "progress-toggle" : "header-progress-toggle"}`}
      aria-label={t(settings.progressCollapsed ? "Show progress bars" : "Hide progress bars")}
      title={t(settings.progressCollapsed ? "Show progress bars" : "Hide progress bars")}
      onClick={() => update({ progressCollapsed: !settings.progressCollapsed })}>
      <ChartNoAxesCombined aria-hidden="true" />
    </button>;
}

interface TaskChecklistProps {
  plan: PlanSummary | null | undefined;
  paneId?: string | undefined;
  machineId: string;
  connected: boolean;
}

function TaskChecklist({ plan, paneId, machineId, connected }: TaskChecklistProps) {
  const t = useT();
  const id = useId();
  const percent = connected ? planPercent(plan) : null;
  const [open, setOpen] = useState(() => percent !== null);
  const [result, setResult] = useState<{ key: string; steps: PlanStep[] | null; failed: boolean } | null>(null);
  const key = `${machineId}:${paneId ?? ""}`;
  // 2026-11-09: the summary has counts only; fetch the agent's real steps instead of inventing checklist labels.
  useEffect(() => {
    if (!open || !connected || !paneId || percent === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (): Promise<void> => {
      try {
        const next = await fetchPanePlan(paneId, machineId);
        if (active) setResult({ key, steps: next.steps, failed: false });
      } catch {
        if (active) setResult({ key, steps: null, failed: true });
      }
      if (active) timer = setTimeout(() => void load(), 5000);
    };
    setResult(null);
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [open, connected, paneId, machineId, key, percent, plan?.current, plan?.total]);
  const shown = result?.key === key ? result : null;
  return <section className="task-checklist" aria-label={t("Task progress")}>
    <button type="button" className="task-checklist-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <ChartNoAxesCombined aria-hidden="true" />
      <span className="task-checklist-title">{connected && plan?.current ? plan.current : t("Task progress")}</span>
      <span className="task-checklist-count">{percent !== null && plan ? `${plan.done} / ${plan.total}` : connected ? t("No plan") : t("Progress unavailable")}</span>
      <ChevronDown className="task-checklist-chevron" aria-hidden="true" />
    </button>
    <div className="progress-track task-checklist-track" role="progressbar" aria-label={t("Task progress")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} aria-valuetext={percent === null ? connected ? t("No plan") : t("Progress unavailable") : `${percent}%`}>
      {percent !== null && <span className="progress-fill" style={{ width: `${percent}%` }} />}
    </div>
    {open && <div className="task-checklist-body" id={id}>
      {!connected || !paneId || shown?.failed ? <p className="task-checklist-note" role="status">{t("Progress unavailable")}</p>
        : percent === null || shown && !shown.steps?.length ? <p className="task-checklist-note">{t("No plan")}</p>
        : !shown ? <p className="task-checklist-note" role="status"><LoaderCircle className="task-checklist-loading" aria-hidden="true" />{t("Loading…")}</p>
        : <ol className="task-checklist-steps">{shown.steps?.map(step => <li className={`task-checklist-step is-${step.status}`} key={step.id}>
          {step.status === "completed" ? <Check aria-hidden="true" /> : step.status === "in_progress" ? <LoaderCircle aria-hidden="true" /> : <Circle aria-hidden="true" />}
          <span><span className="visually-hidden">{step.status === "completed" ? t("Done") : step.status === "in_progress" ? t("Working") : t("Waiting")} · </span>{step.status === "in_progress" && step.active ? step.active : step.label}</span>
        </li>)}</ol>}
    </div>}
  </section>;
}

interface ProgressStripProps {
  plan: PlanSummary | null | undefined;
  context: string;
  connected: boolean;
  paneId?: string | undefined;
  machineId?: string | undefined;
}

export function ProgressStrip({ plan, context, connected, paneId, machineId = "local" }: ProgressStripProps) {
  const t = useT();
  const { settings } = useSettings();
  const compactMobile = useMediaQuery("(max-width: 768px)");
  const data = useGoalProgress(settings.showGoalProgress && !settings.progressCollapsed);
  if (settings.progressCollapsed || !settings.showAgentProgress && !settings.showGoalProgress) return null;
  const goals = goalSelection(data.projects ?? [], settings.goalProjectId, context);
  const value = goalPercent(goals);
  const hasAgentPlan = connected && planPercent(plan) !== null;
  const showTask = settings.showAgentProgress && (!compactMobile || hasAgentPlan);
  const showGoal = settings.showGoalProgress && (!compactMobile || value !== null);
  if (!showTask && !showGoal) return null;
  const detail = [goals.map((project) => project.name).join(" · "), goals.length > 1 ? t("Average completion of the selected goals") : null,
    data.checkedAt ? new Date(data.checkedAt).toLocaleString() : null, data.stale ? t("Stale") : null].filter(Boolean).join(" · ");
  return <div className="progress-strip">
    {showTask && <TaskChecklist key={`${machineId}:${paneId ?? ""}`} plan={plan} paneId={paneId} machineId={machineId} connected={connected} />}
    {showGoal && <Meter label={t("Goal progress")} caption={goals.length > 1 ? t("{n} goals", { n: goals.length }) : goals[0]?.name} value={value} detail={detail || t("Progress unavailable")} empty={t("Progress unavailable")} stale={data.stale} />}
    </div>;
}
