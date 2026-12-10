import { describe, expect, it } from "bun:test";
import type { StatusJob } from "../../shared/project-board.ts";
import type { HerdrPane } from "../../shared/protocol.ts";
import { agentRows, duration, engineDetail, gpuDetail, jobDetail, statusStale, UNKNOWN_STATUS_BOARD } from "./statusBoard.ts";

const NOW = 1_796_260_000_000;
const job = (patch: Partial<StatusJob>): StatusJob => ({ id: "GEO-400:steps", issue: "GEO-400", issue_title: "Video steps", name: "steps",
  state: "running", value: 179, target: 249, percent: 71.9, rate_per_hour: 12.5, eta_hours: 5.6, moved_at: NOW / 1000 - 180, value_since: NOW / 1000 - 180, ...patch });
const pane = (id: string, status: HerdrPane["agent_status"], label: string | null, agent: string | null = "claude"): HerdrPane =>
  ({ pane_id: id, agent, agent_status: status, label, focused: false, revision: 0, tab_id: "t", terminal_id: "x", workspace_id: "w" });

describe("status rows (NIK-834)", () => {
  it("writes step, count, speed, ETA and last growth in one line", () => {
    expect(jobDetail(job({}), NOW)).toBe("шаг steps · 179 из 249 · 13/ч · ETA 5 ч 36 мин · рост 3 мин назад");
  });

  it("writes ? for every value the probe did not have, never 0", () => {
    const line = jobDetail(job({ state: "unknown", value: null, target: null, rate_per_hour: null, eta_hours: null, moved_at: null, value_since: null }), NOW);
    expect(line).toBe("шаг steps · счёт ? · скорость ? · ETA ? · рост ?");
    expect(jobDetail(job({ name: "GEO-400" }), NOW)).toBe("179 из 249 · 13/ч · ETA 5 ч 36 мин · рост 3 мин назад");
    expect(jobDetail(job({ state: "stalled", moved_at: null, value_since: NOW / 1000 - 2400 }), NOW)).toContain("без роста 40 мин");
  });

  it("counts a snapshot older than 10 minutes, or none, as stale", () => {
    expect(statusStale({ ...UNKNOWN_STATUS_BOARD, status: "ok", generated_at: NOW / 1000 - 120 }, NOW)).toBe(false);
    expect(statusStale({ ...UNKNOWN_STATUS_BOARD, status: "ok", generated_at: NOW / 1000 - 700 }, NOW)).toBe(true);
    expect(statusStale(UNKNOWN_STATUS_BOARD, NOW)).toBe(true);
  });

  it("lists working and waiting agents, waiting first, and only counts the rest", () => {
    const rows = agentRows([pane("a", "working", "NIK-834 Agent status alerts"), pane("b", "done", "x"), pane("c", "blocked", "Saraev intel"),
      pane("d", "idle", null), pane("e", "working", "shell", null)]);
    expect(rows.active.map((row) => [row.paneId, row.status, row.key])).toEqual([["c", "blocked", null], ["a", "working", "NIK-834"]]);
    expect(rows.resting).toBe(2);
  });

  it("formats GPU and engine lines with their unknown states", () => {
    expect(gpuDetail({ name: "Spark d2d1", state: "up", model: "Qwen", running: 1, waiting: 2, tokens_per_second: 10.45, detail: null })).toBe("запросов 1 + 2 ждут · 10 ток/с");
    expect(gpuDetail({ name: "Spark d2d1", state: "up", model: "Qwen", running: null, waiting: null, tokens_per_second: null, detail: null })).toBe("запросы ? · ток/с ?");
    expect(gpuDetail({ name: "x", state: "unknown", model: null, running: null, waiting: null, tokens_per_second: null, detail: "no API key" })).toBe("нет данных (no API key)");
    expect(engineDetail({ name: "engine-queue.service", state: "failed", since: null, exit_status: "1" })).toBe("сбой, код 1 · journalctl --user -u engine-queue.service");
    expect(engineDetail({ name: "geo-engine.service", state: "missing", since: null, exit_status: null })).toBe("unit не найден");
    expect(duration(50)).toBe("2 д 2 ч");
  });
});
