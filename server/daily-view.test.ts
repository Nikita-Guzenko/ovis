import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { parseDailyView, readDailyView, UNKNOWN_DAILY_VIEW } from "./daily-view.ts";
import { ProjectBoardService } from "./project-board.ts";
import { UNKNOWN_STATUS } from "./status-board.ts";

const VIEW = {
  generated_at: 1796260000, day: "2026-12-06", overall: "attention",
  lines: [
    { id: "system", label: "Система", status: "ok", badge: "OK", text: "Все серверы и связь работают" },
    { id: "messages", label: "Ждут ответа", status: "waiting", badge: "2", text: "Ана (WhatsApp) и Олег (Telegram)" },
    { id: "tip", label: "Совет дня", status: "ok", badge: "1", text: "Ответь Ане до 12:00: она ждёт цену" },
  ],
  action: { kind: "send_draft", text: "Отправить черновик Ане", command: "send 1", draft_preview: "Здравствуйте, Ана! Цена — 120 $." },
};

/** A real executable at the real execFile boundary: it prints `body` for `json` and fails for any other argument. */
function fakeCli(dir: string, body: string, exit = 0): string {
  const path = join(dir, "daily-view");
  writeFileSync(path, `#!/bin/sh\n[ "$1" = json ] || exit 64\ncat <<'EOF'\n${body}\nEOF\nexit ${exit}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("daily view reader (NIK-853)", () => {
  it("keeps every field of a valid view", () => {
    const data = parseDailyView(VIEW);
    expect(data.status).toBe("ok");
    expect(data.generated_at).toBe(1796260000);
    expect(data.day).toBe("2026-12-06");
    expect(data.overall).toBe("attention");
    expect(data.lines.map((line) => [line.id, line.status, line.badge])).toEqual([["system", "ok", "OK"], ["messages", "waiting", "2"], ["tip", "ok", "1"]]);
    expect(data.action).toEqual({ ...VIEW.action, kind: "send_draft" });
  });

  it("reads a malformed or partial view as unknown as a whole, never half shown", () => {
    const bad: unknown[] = [
      null, [], "x", {},
      { ...VIEW, generated_at: "now" },
      { ...VIEW, generated_at: Number.NaN },
      { ...VIEW, generated_at: undefined },
      { ...VIEW, overall: "green" },
      { ...VIEW, lines: VIEW.lines.slice(0, 2) },
      { ...VIEW, lines: [...VIEW.lines, VIEW.lines[0]] },
      { ...VIEW, lines: [VIEW.lines[1], VIEW.lines[0], VIEW.lines[2]] },
      { ...VIEW, lines: [{ ...VIEW.lines[0], status: "fine" }, VIEW.lines[1], VIEW.lines[2]] },
      { ...VIEW, lines: [{ ...VIEW.lines[0], text: 5 }, VIEW.lines[1], VIEW.lines[2]] },
      { ...VIEW, lines: [{ ...VIEW.lines[0], label: undefined }, VIEW.lines[1], VIEW.lines[2]] },
      { ...VIEW, action: undefined },
      { ...VIEW, action: { ...VIEW.action, kind: "send_now" } },
      { ...VIEW, action: { ...VIEW.action, command: 1 } },
      { ...VIEW, action: { ...VIEW.action, draft_preview: undefined } },
      { ...VIEW, day: 20261206 },
    ];
    for (const value of bad) expect(parseDailyView(value)).toEqual(UNKNOWN_DAILY_VIEW);
  });

  it("never says OK in the unknown view", () => {
    expect(UNKNOWN_DAILY_VIEW.lines.map((line) => [line.label, line.status, line.badge])).toEqual([
      ["Система", "unknown", "?"], ["Ждут ответа", "unknown", "?"], ["Совет дня", "unknown", "?"]]);
    expect(JSON.stringify(UNKNOWN_DAILY_VIEW)).not.toMatch(/OK|Всё работает/);
    expect(UNKNOWN_DAILY_VIEW.action.kind).toBe("none");
  });

  it("runs `daily-view json` and returns unknown for a missing CLI, a failed run, bad JSON or a timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-daily-"));
    try {
      expect(await readDailyView(fakeCli(dir, JSON.stringify(VIEW)))).toEqual(parseDailyView(VIEW));
      expect(await readDailyView(join(dir, "missing"))).toEqual(UNKNOWN_DAILY_VIEW);
      expect(await readDailyView(fakeCli(dir, JSON.stringify(VIEW), 1))).toEqual(UNKNOWN_DAILY_VIEW);
      expect(await readDailyView(fakeCli(dir, "{not json"))).toEqual(UNKNOWN_DAILY_VIEW);
      const slow = join(dir, "slow");
      writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n");
      chmodSync(slow, 0o755);
      expect(await readDailyView(slow, 200)).toEqual(UNKNOWN_DAILY_VIEW);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("serves the view with the Linear board, and a failed view does not touch Linear data", async () => {
    const answer = { active: { nodes: [{ identifier: "NIK-853", title: "One simple daily view", description: "", state: { name: "Doing" },
      labels: { nodes: [] }, project: { name: "Ovis" }, team: { key: "NIK" } }] }, done: { nodes: [] }, next: { nodes: [] } };
    const foreman = async () => ({ status: "unknown" as const, generated_at: null, jobs: null });
    const status = async () => UNKNOWN_STATUS;

    const ok = await new ProjectBoardService(async () => answer, Date.now, foreman, status, async () => parseDailyView(VIEW)).get();
    expect(ok.dailyView?.status).toBe("ok");
    expect(ok.projects?.[0]?.tasks[0]?.key).toBe("NIK-853");

    const failed = await new ProjectBoardService(async () => answer, Date.now, foreman, status, async () => { throw new Error("daily-view crashed"); }).get();
    expect(failed.dailyView).toEqual(UNKNOWN_DAILY_VIEW);
    expect(failed.stale).toBe(false);
    expect(failed.projects?.[0]?.tasks[0]?.key).toBe("NIK-853");

    const dir = mkdtempSync(join(tmpdir(), "ovis-daily-"));
    try {
      const missing = await new ProjectBoardService(async () => answer, Date.now, foreman, status, () => readDailyView(join(dir, "missing"))).get();
      expect(missing.dailyView).toEqual(UNKNOWN_DAILY_VIEW);
      expect(missing.projects?.[0]?.name).toBe("Ovis");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
