import type { BoardProject, BoardTask } from "../../shared/project-board.ts";
import type { AgentStatus, PlanSummary } from "../../shared/protocol.ts";

export const waitsForUser = (task: BoardTask): boolean => task.status === "approve" || task.status === "decide" || task.status === "wait";

const bounded = (value: number, maximum: number): number => Math.min(maximum, Math.max(0, value));

/** A live plan divides only the next unchecked DoD item, never the whole task (NIK-716, 19 Nov 2026). */
export function taskPercent(task: BoardTask, plan?: PlanSummary): number {
  if (!Number.isFinite(task.total) || task.total <= 0) return 0;
  const checked = bounded(Number.isFinite(task.checked) ? task.checked : 0, task.total);
  if (!plan || !Number.isFinite(plan.total) || plan.total <= 0 || !Number.isFinite(plan.done)) {
    return Math.round(100 * checked / task.total);
  }
  const fraction = bounded(plan.done, plan.total) / plan.total;
  // Floor the live fraction: the displayed next percent has to be earned, not rounded up.
  return Math.floor(100 * bounded(checked + fraction, task.total) / task.total);
}

/** A project's percent as the prototype counts it: the mean of its tasks, done ones at 100 and the Next queue at 0. */
export function projectStats(project: BoardProject, plans?: ReadonlyMap<string, PlanSummary>): { percent: number; count: number; waiting: number } {
  const values = [...project.tasks.map((task) => taskPercent(task, plans?.get(task.key))), ...project.done.map(() => 100), ...Array<number>(project.next.count).fill(0)];
  return {
    percent: values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0,
    count: values.length,
    waiting: project.tasks.filter(waitsForUser).length,
  };
}

/** Filled cells of a 10-cell block bar. */
export function barCells(percent: number, width = 10): number {
  if (percent >= 100) return width;
  return Math.floor(percent * width / 100);
}

const KEY = /\b([a-z][a-z0-9]{1,6})-(\d{1,6})\b/gi;

/**
 * Issue keys named in a pane's title or folder ("◑ POC-204 Cloud build server",
 * ~/.cache/agent-wt/demo-app-eng-204), upper-cased; only keys of teams on the board count.
 */
export function paneIssueKeys(text: string, teams: ReadonlySet<string>): string[] {
  const keys: string[] = [];
  for (const match of text.matchAll(KEY)) {
    const team = match[1]!.toUpperCase();
    if (teams.has(team)) keys.push(`${team}-${Number(match[2])}`);
  }
  return keys;
}

interface PaneLike { agent_status: AgentStatus; agent?: string | null; cwd?: string | null; terminal_title_stripped?: string | null; title?: string | null; label?: string | null; plan?: PlanSummary | null }

const RANK: Partial<Record<AgentStatus, number>> = { working: 3, blocked: 2, done: 1, idle: 0 };

/** A plan belongs to the explicit current issue, not an older issue named by its worktree (19 Nov 2026). */
function planIssueKeys(pane: PaneLike, teams: ReadonlySet<string>): string[] {
  const explicit = [pane.label, pane.terminal_title_stripped ?? pane.title].filter(Boolean).join(" ");
  // Read every explicit key before filtering teams: an off-board issue must not fall back to an old cwd.
  const allTeams = new Set([...explicit.matchAll(KEY)].map((match) => match[1]!.toUpperCase()));
  const keys = [...new Set(paneIssueKeys(explicit, allTeams))];
  if (keys.length > 0) return keys.length === 1 && teams.has(keys[0]!.split("-")[0]!) ? keys : [];
  const folders = [...new Set(paneIssueKeys(pane.cwd ?? "", teams))];
  return folders.length === 1 ? folders : [];
}

/** Both maps use the same busiest-pane and tie rules; only plans require a single current issue identity. */
function panesByIssue(panes: readonly PaneLike[], projects: readonly BoardProject[], forPlans = false): Map<string, PaneLike> {
  const teams = new Set(projects.flatMap((project) => project.tasks.map((task) => task.key.split("-")[0]!)));
  const found = new Map<string, PaneLike>();
  for (const pane of panes) {
    if (!pane.agent) continue;
    const text = [pane.label, pane.terminal_title_stripped ?? pane.title, pane.cwd].filter(Boolean).join(" ");
    const keys = forPlans ? planIssueKeys(pane, teams) : paneIssueKeys(text, teams);
    for (const key of keys) {
      const before = found.get(key);
      if (before === undefined || (RANK[pane.agent_status] ?? -1) > (RANK[before.agent_status] ?? -1)) found.set(key, pane);
    }
  }
  return found;
}

/** The agent status of each issue key a pane names, the busiest when several panes name one key. Panes without an agent are left out. */
export function agentsByIssue(panes: readonly PaneLike[], projects: readonly BoardProject[]): Map<string, AgentStatus> {
  return new Map([...panesByIssue(panes, projects)].map(([key, pane]) => [key, pane.agent_status]));
}

/** Existing pane snapshots carry the plan; no extra reads or model estimates (NIK-716, 19 Nov 2026). */
export function plansByIssue(panes: readonly PaneLike[], projects: readonly BoardProject[]): Map<string, PlanSummary> {
  const found = new Map<string, PlanSummary>();
  for (const [key, pane] of panesByIssue(panes, projects, true)) {
    const plan = pane.plan;
    if (pane.agent_status === "working" && plan && Number.isFinite(plan.done) && Number.isFinite(plan.total) && plan.total > 0) {
      found.set(key, plan);
    }
  }
  return found;
}
