import type { GoalProject } from "../../shared/goal-progress.ts";
import type { PlanSummary } from "../../shared/protocol.ts";

export function planPercent(plan: PlanSummary | null | undefined): number | null {
  if (!plan || !Number.isFinite(plan.done) || !Number.isFinite(plan.total) || plan.total <= 0 || plan.done < 0 || plan.done > plan.total) return null;
  return Math.round(100 * plan.done / plan.total);
}

export function goalSelection(projects: readonly GoalProject[], selected: string, context: string): readonly GoalProject[] {
  if (selected === "all") return projects;
  if (selected !== "auto") return projects.filter((project) => project.id === selected);
  const lower = context.toLowerCase();
  const matched = projects.filter((project) => {
    if (!project.name.includes(":")) return false;
    const prefix = project.name.split(":")[0]?.trim().toLowerCase();
    if (!prefix) return false;
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i").test(lower);
  });
  return matched.length > 0 ? matched : projects;
}

export function goalPercent(projects: readonly GoalProject[]): number | null {
  return projects.length === 0 ? null : Math.round(100 * projects.reduce((sum, project) => sum + project.progress, 0) / projects.length);
}
