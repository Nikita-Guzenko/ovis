import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GoalProgressData, GoalProject } from "../shared/goal-progress.ts";

const run = promisify(execFile);
const QUERY = '{ projects(first: 100, filter: { state: { eq: "started" } }) { nodes { id name progress state } pageInfo { hasNextPage } } }';

/** One read-only GraphQL call through the user's linear-axi, which holds the Linear key. */
export async function linearApi(query: string, maxBuffer = 512 * 1024): Promise<unknown> {
  const { stdout } = await run(join(homedir(), ".local/bin/linear-axi"), ["api", query], { timeout: 15_000, maxBuffer });
  return JSON.parse(stdout);
}

const readLinear = () => linearApi(QUERY);

/** A bounded, cached, read-only source. Failures retain the last good values with a stale marker. */
export class GoalProgressService {
  private data: GoalProgressData = { projects: null, checkedAt: null, stale: false };
  private expires = 0;
  private pending: Promise<GoalProgressData> | null = null;

  constructor(private readonly read: () => Promise<unknown> = readLinear, private readonly now = Date.now) {}

  get(): Promise<GoalProgressData> {
    if (this.now() < this.expires) return Promise.resolve(this.data);
    if (this.pending) return this.pending;
    this.pending = this.load().finally(() => { this.pending = null; });
    return this.pending;
  }

  /** Serves the last completed snapshot immediately while refreshing in the background after expiry. */
  getStaleWhileRevalidate(): Promise<GoalProgressData> {
    if (this.now() < this.expires) return Promise.resolve(this.data);
    const refresh = this.pending ?? (this.pending = this.load().finally(() => { this.pending = null; }));
    if (this.expires === 0) return refresh;
    void refresh.catch(() => undefined);
    return Promise.resolve(this.data);
  }

  private async load(): Promise<GoalProgressData> {
    try {
      const value = await this.read() as { projects?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean } } };
      if (!Array.isArray(value?.projects?.nodes) || value.projects.pageInfo?.hasNextPage) throw new Error("Incomplete goal data");
      const projects: GoalProject[] = [];
      for (const entry of value.projects.nodes) {
        if (typeof entry !== "object" || entry === null) throw new Error("Invalid goal");
        const project = entry as Record<string, unknown>;
        if (project["state"] !== "started") continue;
        if (typeof project["id"] !== "string" || typeof project["name"] !== "string"
          || typeof project["progress"] !== "number" || !Number.isFinite(project["progress"])
          || project["progress"] < 0 || project["progress"] > 1) throw new Error("Invalid goal progress");
        projects.push({ id: project["id"], name: project["name"], progress: project["progress"] });
      }
      this.data = { projects, checkedAt: new Date(this.now()).toISOString(), stale: false };
    } catch {
      this.data = { ...this.data, stale: true };
    }
    this.expires = this.now() + 60_000;
    return this.data;
  }
}

export const goalProgress = new GoalProgressService();
