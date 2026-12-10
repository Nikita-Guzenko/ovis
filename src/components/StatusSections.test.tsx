import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { StatusBoardData } from "../../shared/project-board.ts";
import { StatusSections } from "./StatusSections.tsx";

const board = (generatedAt: number): StatusBoardData => ({
  status: "ok", generated_at: generatedAt,
  jobs: { status: "ok", hidden_stale: 0, rows: [] },
  engine: { status: "ok", rows: [{ name: "engine-queue.service", state: "idle", since: null, exit_status: "0" }] },
  gpu: { status: "ok", rows: [{ name: "Spark d2d1", state: "up", model: "Qwen", running: 1, waiting: 0, tokens_per_second: 30, detail: null }] },
  health: { status: "ok", generated_at: generatedAt, rows: [
    { name: "proxy brazil", status: "ok", text: "200.10.5.100", fixed: "restarted brazil-socks-proxy.service" },
    { name: "quota agy", status: "down", text: "0 % left", fixed: null },
  ] },
});

describe("status sections (NIK-834 review)", () => {
  it("shows a fresh snapshot's servers as Up", () => {
    const html = renderToStaticMarkup(<StatusSections data={board(Date.now() / 1000 - 60)} panes={[]} panesKnown />);
    expect(html).toContain(">Up<");
    expect(html).not.toContain("старые");
  });

  it("shows an old snapshot as unknown in every section, never a green Up", () => {
    const html = renderToStaticMarkup(<StatusSections data={board(Date.now() / 1000 - 3600)} panes={[]} panesKnown />);
    expect(html).toContain("данные статуса старые");
    expect(html).not.toContain(">Up<");
    expect(html).not.toContain(">OK<");
  });

  it("shows one health line with a dot per check and a detail row only for the bad and fixed ones (NIK-851)", () => {
    const html = renderToStaticMarkup(<StatusSections data={board(Date.now() / 1000 - 60)} panes={[]} panesKnown />);
    expect(html).toContain("Связь и квоты");
    expect(html).toContain(">1/2<");
    expect(html).toContain("quota agy: не работает · 0 % left");
    expect(html).toContain("proxy brazil: исправлено сам (restarted brazil-socks-proxy.service)");
    expect(html).toContain('class="pd-agent is-blocked">○');
    expect(html).toContain('class="pd-agent is-done">●');
  });

  it("shows health as no data when the snapshot has no health section", () => {
    const data = { ...board(Date.now() / 1000 - 60), health: { status: "unknown" as const, rows: [], generated_at: null } };
    const html = renderToStaticMarkup(<StatusSections data={data} panes={[]} panesKnown />);
    expect(html).toContain("health-watch.timer");
  });

  it("expires the health line on its own run time, even inside a fresh status snapshot (review 2)", () => {
    const now = Date.now() / 1000;
    const old = board(now - 60);
    const html = renderToStaticMarkup(<StatusSections data={{ ...old, health: { ...old.health, generated_at: now - 26 * 60 } }} panes={[]} panesKnown />);
    expect(html).toContain("health-watch.timer");
    expect(html).not.toContain(">1/2<");
  });

  it("says no data, not no agents, while there is no herdr snapshot", () => {
    const html = renderToStaticMarkup(<StatusSections data={board(Date.now() / 1000 - 60)} panes={[]} panesKnown={false} />);
    expect(html).toContain("нет данных: нет связи с herdr");
    expect(html).not.toContain("нет работающих агентов");
  });
});
