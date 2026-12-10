import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { ProjectBoardService } from "./project-board.ts";
import { parseStatusBoard, readStatusBoard, UNKNOWN_STATUS } from "./status-board.ts";

const CLI = join(process.env.HOME!, ".local/bin/status-alerts");

const SNAPSHOT = {
  version: 1, generated_at: 1796260000.5,
  jobs: { status: "ok", hidden_stale: 133, idle: 226, rows: [
    { id: "GEO-400:steps", issue: "GEO-400", issue_title: "Video steps autopilot", name: "steps", state: "running", value: 179, target: 249,
      percent: 71.9, rate_per_hour: 12.5, eta_hours: 5.6, moved_at: 1796259900, value_since: 1796259900, units: ["a.service"], error: null },
    { id: "POC-8:broken", issue: "POC-8", issue_title: null, name: "broken", state: "unknown", value: null, target: null,
      percent: null, rate_per_hour: null, eta_hours: null, moved_at: null, value_since: 1796259000, units: ["b.service"], error: "counter unknown" },
  ] },
  agents: { status: "ok", rows: [] },
  engine: { status: "ok", units: [{ name: "engine-queue.service", state: "failed", result: "exit-code", exit_status: "1", since: 1796259720 }] },
  gpu: { status: "ok", servers: [{ name: "Spark d2d1", state: "up", model: "Qwen", running: 1, waiting: 0, tokens_per_second: 10.4, detail: null }] },
  alerts: { mac: "idle", pending: 0, recent: [], baseline: false },
  health: { status: "ok", generated_at: 1796260000, checks: [
    { name: "proxy relay", status: "down", text: "no IP", fixed: null },
    { name: "tailscale", status: "ok", text: "running", fixed: "tailscale up" },
  ] },
};

describe("status-alerts consumer (NIK-834)", () => {
  it("parses health-watch checks and reads a bad health row as unknown (NIK-851)", () => {
    const data = parseStatusBoard(SNAPSHOT);
    expect(data.health.status).toBe("ok");
    expect(data.health.generated_at).toBe(1796260000);
    expect(data.health.rows).toEqual([
      { name: "proxy relay", status: "down", text: "no IP", fixed: null },
      { name: "tailscale", status: "ok", text: "running", fixed: "tailscale up" },
    ]);
    expect(parseStatusBoard({ ...SNAPSHOT, health: { status: "ok", checks: [{ name: "x", status: "green", text: "" }] } }).health.status).toBe("unknown");
    expect(parseStatusBoard({ ...SNAPSHOT, health: undefined }).health.status).toBe("unknown");
    expect(parseStatusBoard({ ...SNAPSHOT, health: { ...SNAPSHOT.health, generated_at: "soon" } }).health.status).toBe("unknown");
    expect(parseStatusBoard({ ...SNAPSHOT, health: { ...SNAPSHOT.health, checks: [{ name: 5, status: "ok", text: "", fixed: null }] } }).health.status).toBe("unknown");
  });

  it("reads the real CLI from an isolated snapshot and keeps every field the drawer shows", async () => {
    const home = mkdtempSync(join(tmpdir(), "ovis-status-"));
    try {
      writeFileSync(join(home, "status.json"), JSON.stringify(SNAPSHOT));
      const data = await readStatusBoard(CLI, 5000, { ...process.env, STATUS_ALERTS_HOME: home });
      expect(data.status).toBe("ok");
      expect(data.generated_at).toBe(1796260000.5);
      expect(data.jobs.hidden_stale).toBe(133);
      expect(data.jobs.rows.map((job) => [job.issue, job.state, job.value, job.rate_per_hour])).toEqual([["GEO-400", "running", 179, 12.5], ["POC-8", "unknown", null, null]]);
      expect(data.engine.rows[0]).toEqual({ name: "engine-queue.service", state: "failed", since: 1796259720, exit_status: "1" });
      expect(data.gpu.rows[0]?.tokens_per_second).toBe(10.4);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("returns unknown, not an empty board, when the CLI has no snapshot or is missing", async () => {
    const home = mkdtempSync(join(tmpdir(), "ovis-status-"));
    try {
      expect(await readStatusBoard(CLI, 5000, { ...process.env, STATUS_ALERTS_HOME: home })).toEqual(UNKNOWN_STATUS);
      expect(await readStatusBoard(join(home, "missing"))).toEqual(UNKNOWN_STATUS);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("marks only the malformed section unknown", () => {
    const broken = { ...SNAPSHOT, gpu: { status: "ok", servers: [{ name: "Spark d2d1", state: "sideways" }] }, engine: { status: "unknown", error: "x", units: [] } };
    const data = parseStatusBoard(broken);
    expect(data.status).toBe("ok");
    expect(data.jobs.status).toBe("ok");
    expect(data.gpu).toEqual({ status: "unknown", rows: [] });
    expect(data.engine).toEqual({ status: "unknown", rows: [] });
    expect(parseStatusBoard({ jobs: SNAPSHOT.jobs })).toEqual(UNKNOWN_STATUS);
    // a row with a wrong type hides the whole section rather than a half-true list
    const badJob = { ...SNAPSHOT, jobs: { ...SNAPSHOT.jobs, rows: [{ ...SNAPSHOT.jobs.rows[0], value: "179" }] } };
    expect(parseStatusBoard(badJob).jobs).toEqual({ status: "unknown", rows: [], hidden_stale: null });
  });

  it("serves the snapshot with the Linear board, and a failed status read does not touch Linear data", async () => {
    const answer = { active: { nodes: [] }, done: { nodes: [] }, next: { nodes: [] } };
    const unknownForeman = async () => ({ status: "unknown" as const, generated_at: null, jobs: null });
    const ok = new ProjectBoardService(async () => answer, Date.now, unknownForeman, async () => parseStatusBoard(SNAPSHOT));
    expect((await ok.get()).status?.jobs.rows.length).toBe(2);
    const failing = new ProjectBoardService(async () => answer, Date.now, unknownForeman, async () => { throw new Error("boom"); });
    const data = await failing.get();
    expect(data.status).toEqual(UNKNOWN_STATUS);
    expect(data.projects).toEqual([]);
    expect(data.stale).toBe(false);
  });
});
