import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { buildBoard, dodCount, groupName, ProjectBoardService, readForemanBoard, taskStatus } from "./project-board.ts";
import { UNKNOWN_STATUS } from "./status-board.ts";
import { UNKNOWN_DAILY_VIEW } from "./daily-view.ts";
import { UNKNOWN_EVENING_DIGEST, UNKNOWN_EXECUTIVE_STATE } from "./executive-state.ts";

const issue = (key: string, state: string, labels: string[], project: string | null, description = "") => ({
  identifier: key, title: `Task ${key}`, description, state: { name: state },
  labels: { nodes: labels.map((name) => ({ name })) }, project: project === null ? null : { name: project }, team: { key: key.split("-")[0], name: "Team" },
});

const ANSWER = {
  active: { nodes: [
    issue("POC-1", "Doing", [], "AlphaStore (until 31 Oct)", "## Summary\n- [x] not DoD\n## Done when (DoD)\n- [x] one\n- [ ] two\n\n## Facts\n- [ ] not DoD"),
    issue("POC-2", "Waiting", ["needs-approval"], "AlphaStore (until 31 Oct)"),
    issue("NIK-3", "Waiting", ["Blocked"], null, "- [X] a\n* [ ] b"),
    issue("TYA-4", "Doing", ["Needs decision"], "BetaStore: Yandex and Google index the site"),
  ], pageInfo: { hasNextPage: false } },
  done: { nodes: [{ identifier: "POC-9", title: "Shipped", project: { name: "AlphaStore (until 31 Oct)" }, team: { key: "POC" } }] },
  next: { nodes: ["POC-20", "POC-21", "POC-22"].map((identifier) => ({ identifier, project: { name: "AlphaStore (until 31 Oct)" }, team: { key: "POC" } })) },
};

describe("project board", () => {
  it("counts only the Done when section's checkboxes, or all when there is none", () => {
    expect(dodCount("## Summary\n- [x] a\n## Done when (DoD)\n- [x] b\n- [ ] c\n## Why\n- [ ] d")).toEqual({ checked: 1, total: 2 });
    expect(dodCount("- [X] a\n* [ ] b\n+ [x] c")).toEqual({ checked: 2, total: 3 });
    expect(dodCount("no list")).toEqual({ checked: 0, total: 0 });
  });

  it("puts approval and decision before blocked, and Waiting alone waits for the user", () => {
    expect(taskStatus("Waiting", ["Blocked", "needs-approval"])).toBe("approve");
    expect(taskStatus("Doing", ["Needs decision"])).toBe("decide");
    expect(taskStatus("Waiting", ["Blocked"])).toBe("blocked");
    expect(taskStatus("Waiting", [])).toBe("wait");
    expect(taskStatus("Doing", ["pr-open"])).toBe("doing");
  });

  it("groups by the project's short name, else by team", () => {
    expect(groupName({ project: { name: "GEO agency (until 31 Oct)" } })).toBe("GEO agency");
    expect(groupName({ project: null, team: { key: "NIK" } })).toBe("Прочее NIK");
  });

  it("builds projects with sorted tasks, recent done and the Next queue", () => {
    const board = buildBoard(ANSWER);
    expect(board.map((project) => project.name)).toEqual(["AlphaStore", "BetaStore", "Прочее NIK"]);
    const alphaStore = board[0]!;
    expect(alphaStore.tasks.map((task) => [task.key, task.status, task.checked, task.total])).toEqual([["POC-2", "approve", 0, 0], ["POC-1", "doing", 1, 2]]);
    expect(alphaStore.done).toEqual([{ key: "POC-9", title: "Shipped" }]);
    expect(alphaStore.next).toEqual({ count: 3, keys: ["POC-20", "POC-21"] });
    expect(board[2]!.tasks[0]).toMatchObject({ key: "NIK-3", status: "blocked", checked: 1, total: 2 });
  });

  it("serves the cache for 25 s, then reads again; a failure keeps the last board, stale", async () => {
    let now = 1_000_000;
    let calls = 0;
    let fail = false;
    const queries: string[] = [];
    const service = new ProjectBoardService(async (query) => { calls += 1; queries.push(query); if (fail) throw new Error("down"); return ANSWER; }, () => now, async () => ({ status: "unknown", generated_at: null, jobs: null }));
    const first = await service.get();
    expect(first.projects?.length).toBe(3);
    expect(first.stale).toBe(false);
    expect(queries[0]).toContain(`completedAt: { gte: "${new Date(now - 2 * 24 * 3600_000).toISOString()}" }`);
    now += 24_000;
    await service.get();
    expect(calls).toBe(1);
    now += 2_000;
    fail = true;
    const stale = await service.get();
    expect(calls).toBe(2);
    expect(stale.stale).toBe(true);
    expect(stale.projects?.length).toBe(3);
  });

  it("refuses an answer without the issue lists", async () => {
    const data = await new ProjectBoardService(async () => ({ errors: ["x"] }), Date.now, async () => ({ status: "unknown", generated_at: null, jobs: null })).get();
    expect(data).toMatchObject({ projects: null, stale: true });
  });

  it("serves stale-while-revalidate immediately after expiry while refreshing in the background", async () => {
    let now = 1_000_000;
    let calls = 0;
    let releaseRefresh!: () => void;
    const updatedAnswer = {
      ...ANSWER,
      done: { nodes: [...ANSWER.done.nodes, { identifier: "POC-10", title: "Fresh", project: { name: "AlphaStore (until 31 Oct)" }, team: { key: "POC" } }] },
    };
    const service = new ProjectBoardService(
      async () => {
        calls += 1;
        if (calls === 1) return ANSWER;
        await new Promise<void>((resolve) => { releaseRefresh = resolve; });
        return updatedAnswer;
      },
      () => now,
      async () => ({ status: "unknown", generated_at: null, jobs: null }),
      async () => UNKNOWN_STATUS,
      async () => UNKNOWN_DAILY_VIEW,
      async () => UNKNOWN_EXECUTIVE_STATE,
      async () => UNKNOWN_EVENING_DIGEST,
    );

    const first = await service.getStaleWhileRevalidate();
    expect(first.projects?.[0]?.done).toHaveLength(1);
    expect(calls).toBe(1);

    now += 30_000;
    // Expired: returns previous board immediately without awaiting the slow background refresh.
    const immediate = await service.getStaleWhileRevalidate();
    expect(immediate.projects?.[0]?.done).toHaveLength(1);
    expect(calls).toBe(2);

    // Concurrent calls while refresh is in flight do not trigger duplicate fetches.
    await service.getStaleWhileRevalidate();
    expect(calls).toBe(2);

    releaseRefresh();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const refreshed = await service.getStaleWhileRevalidate();
    expect(refreshed.projects?.[0]?.done).toHaveLength(2);
    expect(calls).toBe(2);
  });
});

describe("dodCount sections", () => {
  it("keeps a subheading inside the DoD section", () => {
    expect(dodCount("## Done when (DoD)\n- [x] a\n### Production\n- [ ] b\n## Why\n- [ ] c")).toEqual({ checked: 1, total: 2 });
  });
});


describe("foreman backend consumer (NIK-710)", () => {
  it("reads the real CLI in an isolated state directory without creating observations", async () => {
    const state = mkdtempSync(join(tmpdir(), "ovis-foreman-"));
    try {
      const result = await readForemanBoard(join(process.env.HOME!, ".local/bin/foreman"), 3000, { ...process.env, FOREMAN_HOME: state });
      expect(result.status).toBe("ok");
      expect(result.jobs).toEqual([]);
      expect(result.generated_at).toBeNumber();
    } finally { rmSync(state, { recursive: true, force: true }); }
  });

  it("preserves healthy Linear data while missing and timed-out CLIs return unknown", async () => {
    const state = mkdtempSync(join(tmpdir(), "ovis-foreman-"));
    try {
      const binary = join(state, "slow");
      writeFileSync(binary, "#!/usr/bin/env python3\nimport time\ntime.sleep(60)\n", { mode: 0o700 });
      expect(await readForemanBoard(binary, 50)).toEqual({ status: "unknown", generated_at: null, jobs: null });
      const service = new ProjectBoardService(async () => ANSWER, Date.now, () => readForemanBoard(join(state, "missing")));
      const data = await service.get();
      expect(data.projects?.length).toBe(3);
      expect(data.stale).toBe(false);
      expect(data.foreman).toEqual({ status: "unknown", generated_at: null, jobs: null });
    } finally { rmSync(state, { recursive: true, force: true }); }
  });

  it("rejects malformed telemetry and exposes rates with an unknown ETA unchanged", async () => {
    const state = mkdtempSync(join(tmpdir(), "ovis-foreman-"));
    try {
      const binary = join(state, "board");
      const counter = { id: "POC-215:forums", issue: "POC-215", name: "forums", value: 12, rate_per_hour: 2, eta_hours: null, flags: ["STALL"] };
      writeFileSync(binary, "#!/usr/bin/env python3\nimport json\nprint(json.dumps(" + JSON.stringify({ generated_at: 123, jobs: [counter] }).replaceAll("null", "None") + "))\n", { mode: 0o700 });
      expect((await readForemanBoard(binary)).jobs).toEqual([counter]);
      writeFileSync(binary, "#!/usr/bin/env python3\nprint('{}')\n", { mode: 0o700 });
      expect((await readForemanBoard(binary)).status).toBe("unknown");
    } finally { rmSync(state, { recursive: true, force: true }); }
  });
});
