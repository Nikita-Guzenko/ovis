import { describe, expect, it } from "bun:test";
import type { BoardProject } from "../../shared/project-board.ts";
import type { PlanSummary } from "../../shared/protocol.ts";
import { agentsByIssue, barCells, paneIssueKeys, plansByIssue, projectStats, taskPercent } from "./projectBoard.ts";

const project: BoardProject = {
  name: "AlphaStore",
  tasks: [
    { key: "POC-204", title: "Cloud build", status: "doing", checked: 1, total: 4 },
    { key: "POC-8", title: "Icons", status: "approve", checked: 0, total: 0 },
  ],
  done: [{ key: "POC-9", title: "Shipped" }],
  next: { count: 1, keys: ["POC-20"] },
};

describe("project board helpers", () => {
  it("averages tasks, done at 100 and Next at 0", () => {
    expect(projectStats(project)).toEqual({ percent: Math.round((25 + 0 + 100 + 0) / 4), count: 4, waiting: 1 });
  });

  it("fills a 10-cell bar", () => {
    expect([0, 9, 10, 55, 99, 100, 140].map((value) => barCells(value))).toEqual([0, 0, 1, 5, 9, 10, 10]);
  });

  it("reads issue keys of known teams from titles and folders", () => {
    const teams = new Set(["POC", "NIK"]);
    expect(paneIssueKeys("◑ POC-204 Cloud build server", teams)).toEqual(["POC-204"]);
    expect(paneIssueKeys("/home/n/.cache/agent-wt/alpha-app-poc-204", teams)).toEqual(["POC-204"]);
    expect(paneIssueKeys("ovis-nik-707 utf-8 GEO-80", teams)).toEqual(["NIK-707"]);
  });

  it("maps agent panes to issues, the busiest pane winning", () => {
    const agents = agentsByIssue([
      { agent: "claude", agent_status: "idle", terminal_title_stripped: "POC-204 build", cwd: "/x" },
      { agent: "codex", agent_status: "working", cwd: "/w/alpha-app-poc-204" },
      { agent: null, agent_status: "working", terminal_title_stripped: "POC-8 shell" },
    ], [project]);
    expect([...agents]).toEqual([["POC-204", "working"]]);
  });

  it("adds a real plan fraction within the next DoD item and into the project mean", () => {
    const plan: PlanSummary = { done: 3, total: 6, current: "Build" };
    expect(taskPercent(project.tasks[0]!, plan)).toBe(37);
    expect(projectStats(project, new Map([["POC-204", plan]])).percent).toBe(Math.round((37 + 0 + 100 + 0) / 4));
  });

  it("uses plain DoD without a pane, a plan, or any plan steps", () => {
    const task = project.tasks[0]!;
    expect(taskPercent(task)).toBe(25);
    expect(taskPercent(task, { done: 0, total: 0, current: null })).toBe(25);
    expect(taskPercent(task, { done: 0, total: 6, current: "Build" })).toBe(25);
    expect(plansByIssue([], [project]).size).toBe(0);
    expect(plansByIssue([{ agent: "codex", agent_status: "working", cwd: "/w/poc-204" }], [project]).size).toBe(0);
    expect(plansByIssue([{ agent: "codex", agent_status: "working", cwd: "/w/poc-204", plan: { done: 0, total: 0, current: null } }], [project]).size).toBe(0);
  });

  it("uses only the winning working pane's plan, not stale idle or blocked plans", () => {
    const stale: PlanSummary = { done: 6, total: 6, current: null };
    const active: PlanSummary = { done: 3, total: 6, current: "Build" };
    const panes = [
      { agent: "claude", agent_status: "idle" as const, title: "POC-204", plan: stale },
      { agent: "codex", agent_status: "working" as const, cwd: "/w/poc-204", plan: active },
      { agent: "claude", agent_status: "blocked" as const, title: "POC-8", plan: stale },
      { agent: null, agent_status: "working" as const, title: "POC-8", plan: stale },
    ];
    expect([...plansByIssue(panes, [project])]).toEqual([["POC-204", active]]);
    expect([...agentsByIssue(panes, [project])]).toEqual([["POC-204", "working"], ["POC-8", "blocked"]]);
    expect(plansByIssue(panes.filter((pane) => pane.agent !== "codex"), [project]).size).toBe(0);
    expect(plansByIssue([
      { agent: "codex", agent_status: "working", title: "POC-204" },
      { agent: "claude", agent_status: "idle", title: "POC-204", plan: stale },
    ], [project]).size).toBe(0);
  });

  it("bounds malformed counts and does not exceed a completed task", () => {
    const task = project.tasks[0]!;
    expect(taskPercent(task, { done: -3, total: 6, current: null })).toBe(25);
    expect(taskPercent(task, { done: 99, total: 6, current: null })).toBe(50);
    expect(taskPercent(task, { done: Number.NaN, total: 6, current: null })).toBe(25);
    expect(taskPercent(task, { done: 3, total: Number.POSITIVE_INFINITY, current: null })).toBe(25);
    expect(taskPercent({ ...task, checked: 4 }, { done: 6, total: 6, current: null })).toBe(100);
    expect(taskPercent({ ...task, checked: 9 })).toBe(100);
    expect(taskPercent({ ...task, checked: -1 })).toBe(0);
    expect(taskPercent({ ...task, total: 0 }, { done: 3, total: 6, current: null })).toBe(0);
    expect(taskPercent({ ...task, total: Number.NaN })).toBe(0);
  });

  it("assigns a plan to the current title instead of the issue left in its worktree name", () => {
    const plan: PlanSummary = { done: 3, total: 6, current: "Build" };
    const panes = [{ agent: "codex", agent_status: "working" as const, title: "POC-204 Cloud build", cwd: "/w/poc-8", plan }];
    expect([...plansByIssue(panes, [project])]).toEqual([["POC-204", plan]]);
    // Agent dots retain the existing broad title/cwd mapping; only measured progress needs this stricter identity.
    expect([...agentsByIssue(panes, [project])]).toEqual([["POC-204", "working"], ["POC-8", "working"]]);
    expect([...plansByIssue([{ ...panes[0]!, label: "POC-204", title: "POC-204" }], [project])]).toEqual([["POC-204", plan]]);
    expect(plansByIssue([{ ...panes[0]!, title: "NIK-716" }], [project]).size).toBe(0);
    expect([...plansByIssue([{ ...panes[0]!, title: "Build project", cwd: "/w/poc-204" }], [project])]).toEqual([["POC-204", plan]]);
  });

  it("omits an ambiguous explicit issue identity instead of guessing or falling back to cwd", () => {
    const pane = { agent: "codex", agent_status: "working" as const, title: "POC-204 and POC-8", cwd: "/w/poc-204", plan: { done: 3, total: 6, current: "Build" } };
    expect(plansByIssue([pane], [project]).size).toBe(0);
    expect(plansByIssue([{ ...pane, label: "POC-204", title: "POC-8" }], [project]).size).toBe(0);
    expect(plansByIssue([{ ...pane, title: "POC-204 and NIK-716" }], [project]).size).toBe(0);
  });
});
