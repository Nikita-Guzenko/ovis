import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { UNKNOWN_DAILY_VIEW, type DailyViewData } from "../../shared/project-board.ts";
import { UNKNOWN_EXECUTIVE_STATE, type ExecutiveStateData } from "../../shared/executive-state.ts";
import { ProjectDrawer } from "./ProjectDrawer.tsx";
import { TodayBlock } from "./TodayBlock.tsx";

const view = (generatedAt: number): DailyViewData => ({
  status: "ok", generated_at: generatedAt, day: "2026-12-06", overall: "attention",
  lines: [
    { id: "system", label: "Система", status: "ok", badge: "OK", text: "Все серверы и связь работают" },
    { id: "messages", label: "Ждут ответа", status: "waiting", badge: "2", text: "Ана (WhatsApp) и Олег (Telegram)" },
    { id: "tip", label: "Совет дня", status: "ok", badge: "1", text: "Ответь Ане до 12:00" },
  ],
  action: { kind: "send_draft", text: "Отправить черновик Ане", command: "send 1", draft_preview: "Здравствуйте, Ана! Цена — 120 $." },
});

const render = (data: DailyViewData | undefined, detailsOpen = false) =>
  renderToStaticMarkup(<TodayBlock data={data} detailsOpen={detailsOpen} onToggleDetails={() => {}} />);
const count = (html: string, text: string) => html.split(text).length - 1;

describe("today block (NIK-853)", () => {
  it("shows 3 lines and 1 action from a fresh view", () => {
    const html = render(view(Date.now() / 1000 - 60));
    expect(count(html, 'class="today-line"')).toBe(3);
    for (const label of ["Система", "Ждут ответа", "Совет дня"]) expect(html).toContain(`<b>${label}</b>`);
    expect(html).toContain('class="today-pill is-waiting"');
    expect(html).toContain(">Внимание<");
    expect(count(html, 'class="today-action"')).toBe(1);
    expect(html).toContain("Отправить черновик Ане");
    expect(html).toContain("<code>send 1</code>");
    expect(html).toContain("Здравствуйте, Ана!");
  });

  it("shows no action row when the view has none", () => {
    const data = { ...view(Date.now() / 1000 - 60), action: { kind: "none" as const, text: "", command: null, draft_preview: null } };
    expect(render(data)).not.toContain("today-action");
  });

  it("shows unknown, never OK, when the view is missing, failed or old", () => {
    const old = view(Date.now() / 1000 - 26 * 60);
    const future = view(Date.now() / 1000 + 120);
    for (const data of [undefined, UNKNOWN_DAILY_VIEW, old, future, { ...old, generated_at: null }, { ...view(Date.now() / 1000), status: "unknown" as const }]) {
      const html = render(data);
      expect(count(html, 'class="today-line"')).toBe(3);
      expect(count(html, 'class="today-pill is-unknown"')).toBe(4);
      expect(html).toContain(">Неизвестно<");
      expect(html).not.toContain(">OK<");
      expect(html).not.toContain("Всё работает");
      expect(html).not.toContain("send 1");
    }
  });

  it("shows a line the CLI marks unknown as ?, whatever its badge says", () => {
    const fresh = view(Date.now() / 1000 - 60);
    const data = { ...fresh, lines: [{ ...fresh.lines[0]!, status: "unknown" as const, badge: "OK" }, fresh.lines[1]!, fresh.lines[2]!] };
    const html = render(data);
    expect(html).toContain('class="today-pill is-unknown"><span class="today-dot" aria-hidden="true"></span>?<');
    expect(count(html, ">OK<")).toBe(0);
  });

  it("toggles the details with Подробнее and aria-expanded", () => {
    const closed = render(view(Date.now() / 1000 - 60), false);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).toContain("Подробнее ▾");
    const open = render(view(Date.now() / 1000 - 60), true);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain("Скрыть ▴");
    expect(open).toContain('aria-controls="pd-details"');
  });

  it("folds status sections, projects, and legend under Подробнее in ProjectDrawer by default", () => {
    const html = renderToStaticMarkup(<ProjectDrawer open data={{
      projects: [{ name: "VISIBLE_ONLY_IN_DETAILS", tasks: [], done: [], next: { count: 0, keys: [] } }],
      checkedAt: null, stale: false, dailyView: view(Date.now() / 1000 - 60),
    }} panes={[]} panesKnown onClose={() => {}} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Сегодня");
    expect(html).not.toContain("VISIBLE_ONLY_IN_DETAILS");
    expect(html).not.toContain('id="pd-details"');
    expect(html).not.toContain("pd-legend");
  });

  it("renders TodayBlock v2 executive bands (VPS, Portfolio Milestones, GEO) at 0 clicks and expires stale lanes fail-closed", () => {
    const nowSec = Date.now() / 1000;
    const exec: ExecutiveStateData = {
      ...UNKNOWN_EXECUTIVE_STATE,
      generated_at: nowSec - 10,
      day_local: "2026-12-09",
      status: "warn",
      overall: "attention",
      stale: false,
      fast_lane_at: nowSec - 15,
      slow_lane_at: nowSec - 60,
      biz_lane_at: nowSec - 60,
      lanes: {
        fast: { updated_at: nowSec - 15, ttl_seconds: 180, stale: false, status: "warn", error: null },
        slow: { updated_at: nowSec - 60, ttl_seconds: 2700, stale: false, status: "down", error: null },
      },
      ops_health: {
        ...UNKNOWN_EXECUTIVE_STATE.ops_health,
        status: "warn",
        resources: {
          status: "warn", disk_root_pct: 90.2, disk_root_free_gb: 29.2, ram_used_pct: 88.1, ram_avail_gb: 1.8,
          swap_used_pct: 80.2, swap_used_gb: 12.8, psi_mem_some_avg60: 21.0, psi_mem_full_avg60: 7.1, psi_cpu_some_avg60: 18.0, reasons: ["disk 90%"],
        },
      },
      fleet_and_risk: {
        ...UNKNOWN_EXECUTIVE_STATE.fleet_and_risk,
        status: "ok", herdr_ok: true, agents_total: 19, agents_working: 4, agents_blocked: 0, panes_total: 19,
        focus_leak: { status: "warn", day: "2026-12-08", off_window_leak_min: 30, domain_leak_min: 30, blocked_attempts: 0, override_suspected: true, override_domains: ["avito.ru"], summary: "Override 30m" },
      },
      business_milestones: {
        status: "down",
        projects: [
          {
            key: "alpha", name: "AlphaStore", tier: "primary", status: "warn", progress_pct: 37.3, progress_method: "milestone_weighted",
            milestones_done: 0, milestones_total: 3, agents_working: 1, waiting_for_founder: 5,
            primary_outcome: { status: "unknown", label: "Orders", value: null, unit: "", reason: "unverified" }, top_blocker: "POC-261 (blocked)",
          },
        ],
        geo: {
          status: "down", source_url: "http://127.0.0.1:8788/api/projects",
          totals: { projects: 6, blocked: 6, degraded: 0, passed: 0, total_p0: 10, total_p1: 6 },
          sites: [{ id: "alpha.example", domain: "https://alpha.example", status: "BLOCKED", health_score: 52, p0_count: 2, p1_count: 2, stub_families: 6, top_issue: "YML P0", is_flagship: true, indexed_yandex: 2401, indexed_google_pct: 47.5, clicks_7d: null }],
          broken_reason: "6/6 BLOCKED",
        },
      },
    };
    const html = renderToStaticMarkup(<TodayBlock data={view(nowSec - 60)} executive={exec} detailsOpen={false} onToggleDetails={() => {}} />);
    expect(html).toContain("Диск 90%");
    expect(html).toContain("4⚡ / 19 агентов");
    expect(html).toContain("AlphaStore");
    expect(html).toContain("37%<em>M</em>");
    expect(html).toContain("Orders ?");
    expect(html).toContain("6/6 BLK · 10 P0");
    expect(html).toContain("alpha.example 52 · 2P0");
    // Executive down severity merges into TodayBlock header ("Сбой"), never leaving a green "OK" header
    expect(html).toContain(">Сбой<");

    // Stale fast & slow lanes must degrade fail-closed to "?" even if JSON ttl_seconds is inflated
    const staleHtml = renderToStaticMarkup(
      <TodayBlock
        data={{ ...view(nowSec - 60), overall: "ok" }}
        executive={{
          ...exec,
          status: "ok",
          fast_lane_at: nowSec - 600,
          slow_lane_at: nowSec - 5000,
          lanes: {
            fast: { ...exec.lanes.fast, updated_at: nowSec - 600, ttl_seconds: 999999 },
            slow: { ...exec.lanes.slow, updated_at: nowSec - 5000, ttl_seconds: 999999, status: "ok" },
          },
        }}
        detailsOpen={false}
        onToggleDetails={() => {}}
      />,
    );
    const staleHead = staleHtml.split('<ul class="today-lines">')[0]!;
    expect(staleHead).toContain(">Неизвестно<");
    expect(staleHead).not.toContain(">OK<");
    expect(staleHtml).toContain("Быстрая телеметрия устарела");
    expect(staleHtml).toContain("Нет свежих данных по вехам проектов");
    expect(staleHtml).toContain("GEO телеметрия устарела");
    expect(staleHtml).not.toContain("Диск 90%");

    // GEO status=warn with 0 blocked NEVER renders "OK" pill, and focus_leak=unknown surfaces "○ Фокус ?"
    const warnGeoHtml = renderToStaticMarkup(
      <TodayBlock
        data={{ ...view(nowSec - 60), overall: "ok" }}
        executive={{
          ...exec,
          exceptions: [{ id: "infra-down", severity: "down", domain: "infra", label: "Spark", text: "Spark d2d1 down", fix_command: null }],
          fleet_and_risk: {
            ...exec.fleet_and_risk,
            focus_leak: { ...exec.fleet_and_risk.focus_leak, status: "unknown", summary: "Focus telemetry unavailable" },
          },
          business_milestones: {
            ...exec.business_milestones,
            status: "warn",
            geo: {
              ...exec.business_milestones.geo,
              status: "warn",
              totals: { projects: 6, blocked: 0, degraded: 2, passed: 4, total_p0: 0, total_p1: 5 },
            },
          },
        }}
        detailsOpen={false}
        onToggleDetails={() => {}}
      />,
    );
    expect(warnGeoHtml).toContain("2/6 WARN · 5 P1");
    expect(warnGeoHtml).not.toContain("4/6 OK");
    expect(warnGeoHtml).toContain("○ Фокус ?");
    expect(warnGeoHtml).toContain("Spark d2d1 down");
    expect(warnGeoHtml).toContain(">Сбой<");
  });
});
