import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ForemanBoardData, ForemanCounter, BoardProject, BoardTask, BoardTaskStatus, ProjectBoardData } from "../shared/project-board.ts";
import { linearApi } from "./goal-progress.ts";
import { readStatusBoard, UNKNOWN_STATUS } from "./status-board.ts";
import type { DailyViewData, StatusBoardData } from "../shared/project-board.ts";
import type { EveningDigestData, ExecutiveStateData } from "../shared/executive-state.ts";
import { readDailyView, UNKNOWN_DAILY_VIEW } from "./daily-view.ts";
import { readEveningDigest, readExecutiveState, UNKNOWN_EVENING_DIGEST, UNKNOWN_EXECUTIVE_STATE } from "./executive-state.ts";

const runForeman = promisify(execFile);
const UNKNOWN_FOREMAN: ForemanBoardData = { status: "unknown", generated_at: null, jobs: null };
const nullableNumber = (value: unknown): value is number | null => value === null || typeof value === "number" && Number.isFinite(value);

/** 18 Nov 2026: only `board --json` reads stored observations; never sample or dispatch from Ovis. */
export async function readForemanBoard(binary = join(homedir(), ".local/bin/foreman"), timeout = 3000, env = process.env): Promise<ForemanBoardData> {
  try {
    const { stdout } = await runForeman(binary, ["board", "--json"], { timeout, maxBuffer: 2 * 1024 * 1024, env });
    const value: unknown = JSON.parse(stdout);
    if (!value || typeof value !== "object" || !("generated_at" in value) || typeof value.generated_at !== "number"
      || !Number.isFinite(value.generated_at) || !("jobs" in value) || !Array.isArray(value.jobs)) return UNKNOWN_FOREMAN;
    const jobs: ForemanCounter[] = [];
    for (const entry of value.jobs) {
      if (!entry || typeof entry !== "object") return UNKNOWN_FOREMAN;
      const row = entry as Record<string, unknown>;
      if (typeof row.id !== "string" || typeof row.issue !== "string" || typeof row.name !== "string"
        || !nullableNumber(row.value) || !nullableNumber(row.rate_per_hour) || !nullableNumber(row.eta_hours)
        || !Array.isArray(row.flags) || !row.flags.every((flag: unknown) => typeof flag === "string")) return UNKNOWN_FOREMAN;
      jobs.push({ id: row.id, issue: row.issue, name: row.name, value: row.value, rate_per_hour: row.rate_per_hour,
        eta_hours: row.eta_hours, flags: row.flags });
    }
    return { status: "ok", generated_at: value.generated_at, jobs };
  } catch {
    // Missing CLI, timeout, invalid output and failed probes all mean unknown, independently of Linear.
    return UNKNOWN_FOREMAN;
  }
}

/**
 * The project drawer's source (NIK-707): Doing and Waiting issues with their DoD, issues done in
 * the last 2 days, and the Next queue, in one linear-axi call (about 0.6 s, 18 Nov 2026). The
 * state names are this Linear workspace's (Inbox → Next → Doing → Waiting → Done).
 */
function query(since: string): string {
  const team = "team { key name }";
  return `{ active: issues(first: 250, filter: { state: { name: { in: ["Doing", "Waiting"] } } }) { nodes { identifier title description state { name } labels(first: 20) { nodes { name } } project { name } ${team} } pageInfo { hasNextPage } }`
    + ` done: issues(first: 250, filter: { state: { type: { eq: "completed" } }, completedAt: { gte: ${JSON.stringify(since)} } }) { nodes { identifier title project { name } ${team} } pageInfo { hasNextPage } }`
    + ` next: issues(first: 250, filter: { state: { name: { eq: "Next" } } }) { nodes { identifier project { name } ${team} } pageInfo { hasNextPage } } }`;
}

/** At most this old when served: with the client's 30 s poll an issue moved to Done shows within 60 s (NIK-707 DoD). */
const FRESH_MS = 25_000;
const DONE_WINDOW_MS = 2 * 24 * 3600_000;

type Node = Record<string, unknown>;
const str = (value: unknown): string => typeof value === "string" ? value : "";
const nodes = (value: unknown, name: string): Node[] => {
  const list = (value as Record<string, { nodes?: unknown } | undefined> | null)?.[name]?.nodes;
  if (!Array.isArray(list)) throw new Error(`Linear answer has no ${name}`);
  return list.filter((entry): entry is Node => typeof entry === "object" && entry !== null);
};

/** "Alpha (until 31 Oct)" and "Beta: Search indexing" group as Alpha and Beta; no project groups by team. */
export function groupName(issue: Node): string {
  const project = str((issue["project"] as Node | null)?.["name"]).split(/[:(]/)[0]!.trim();
  if (project) return project;
  const team = issue["team"] as Node | null;
  return `Прочее ${str(team?.["key"]) || "?"}`;
}

/** Ticked and all checkboxes of the "Done when" section, or of the whole text when it has none. */
export function dodCount(description: string): { checked: number; total: number } {
  const heading = /^(#{1,6})[^\n]*(done when|\bdod\b)[^\n]*$/im.exec(description);
  let text = description;
  if (heading) {
    const rest = description.slice(heading.index + heading[0].length);
    // a subheading inside the section does not end it
    const end = rest.search(new RegExp(`^#{1,${heading[1]!.length}}\\s`, "m"));
    text = end < 0 ? rest : rest.slice(0, end);
  }
  const boxes = [...text.matchAll(/^\s*[-*+]\s+\[([ xX])\]/gm)];
  return { checked: boxes.filter((box) => box[1] !== " ").length, total: boxes.length };
}

/** The labels lw and the agents set (~/.claude/rules/linear-workflow.md): approval and decision first, they wait for the user. */
export function taskStatus(state: string, labels: readonly string[]): BoardTaskStatus {
  const has = (name: string) => labels.some((label) => label.toLowerCase() === name);
  if (has("needs-approval")) return "approve";
  if (has("needs decision")) return "decide";
  if (has("blocked")) return "blocked";
  return state === "Waiting" ? "wait" : "doing";
}

const ORDER: Record<BoardTaskStatus, number> = { approve: 0, decide: 1, wait: 2, doing: 3, blocked: 4 };

export function buildBoard(answer: unknown): BoardProject[] {
  const groups = new Map<string, BoardProject>();
  const group = (issue: Node) => {
    const name = groupName(issue);
    let project = groups.get(name);
    if (!project) groups.set(name, project = { name, tasks: [], done: [], next: { count: 0, keys: [] } });
    return project;
  };
  for (const issue of nodes(answer, "active")) {
    const labels = nodes(issue, "labels").map((label) => str(label["name"]));
    const task: BoardTask = { key: str(issue["identifier"]), title: str(issue["title"]),
      status: taskStatus(str((issue["state"] as Node | null)?.["name"]), labels), ...dodCount(str(issue["description"])) };
    group(issue).tasks.push(task);
  }
  for (const issue of nodes(answer, "done")) group(issue).done.push({ key: str(issue["identifier"]), title: str(issue["title"]) });
  for (const issue of nodes(answer, "next")) {
    const next = group(issue).next;
    next.count += 1;
    if (next.keys.length < 2) next.keys.push(str(issue["identifier"]));
  }
  const projects = [...groups.values()];
  for (const project of projects) project.tasks.sort((a, b) => ORDER[a.status] - ORDER[b.status]);
  // the most active project first; the "Прочее" groups without a project last
  return projects.sort((a, b) => Number(a.name.startsWith("Прочее ")) - Number(b.name.startsWith("Прочее "))
    || b.tasks.length - a.tasks.length || b.next.count - a.next.count || a.name.localeCompare(b.name));
}

/** Cached like GoalProgressService: one call at a time, a failure keeps the last good board marked stale. */
export class ProjectBoardService {
  private data: ProjectBoardData = { projects: null, checkedAt: null, stale: false };
  private expires = 0;
  private pending: Promise<ProjectBoardData> | null = null;

  constructor(private readonly read: (query: string) => Promise<unknown> = (text) => linearApi(text, 8 * 1024 * 1024), private readonly now = Date.now, private readonly readForeman: () => Promise<ForemanBoardData> = readForemanBoard,
    private readonly readStatus: () => Promise<StatusBoardData> = readStatusBoard,
    private readonly readDaily: () => Promise<DailyViewData> = readDailyView,
    private readonly readExecutive: () => Promise<ExecutiveStateData> = () => readExecutiveState(undefined, this.now()),
    private readonly readEvening: () => Promise<EveningDigestData> = () => readEveningDigest(undefined, this.now())) {}

  get(): Promise<ProjectBoardData> {
    if (this.now() < this.expires) return Promise.resolve(this.data);
    if (this.pending) return this.pending;
    this.pending = this.load().finally(() => { this.pending = null; });
    return this.pending;
  }

  /** Serves the last completed board immediately while refreshing in the background after expiry. */
  getStaleWhileRevalidate(): Promise<ProjectBoardData> {
    if (this.now() < this.expires) return Promise.resolve(this.data);
    const refresh = this.pending ?? (this.pending = this.load().finally(() => { this.pending = null; }));
    if (this.expires === 0) return refresh;
    void refresh.catch(() => undefined);
    return Promise.resolve(this.data);
  }

  private async load(): Promise<ProjectBoardData> {
    // the board is as old as the start of its read, so the cache counts from there
    const started = this.now();
    const foreman = this.readForeman().catch(() => UNKNOWN_FOREMAN);
    const status = this.readStatus().catch(() => UNKNOWN_STATUS);
    const dailyView = this.readDaily().catch(() => UNKNOWN_DAILY_VIEW);
    const executiveState = this.readExecutive().catch(() => UNKNOWN_EXECUTIVE_STATE);
    const eveningDigest = this.readEvening().catch(() => UNKNOWN_EVENING_DIGEST);
    let next: Pick<ProjectBoardData, "projects" | "checkedAt" | "stale">;
    try {
      const projects = buildBoard(await this.read(query(new Date(started - DONE_WINDOW_MS).toISOString())));
      next = { projects, checkedAt: new Date(started).toISOString(), stale: false };
    } catch (error) {
      if (!this.data.stale) console.warn(`project board: Linear read failed: ${error instanceof Error ? error.message : String(error)}`);
      next = { projects: this.data.projects, checkedAt: this.data.checkedAt, stale: true };
    }
    this.data = {
      ...next,
      foreman: await foreman,
      status: await status,
      dailyView: await dailyView,
      executiveState: await executiveState,
      eveningDigest: await eveningDigest,
    };
    this.expires = started + FRESH_MS;
    return this.data;
  }
}

export const projectBoard = new ProjectBoardService();
