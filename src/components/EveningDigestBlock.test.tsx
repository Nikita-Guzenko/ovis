import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { UNKNOWN_EVENING_DIGEST, type EveningDigestData } from "../../shared/executive-state.ts";
import { EveningDigestBlock } from "./EveningDigestBlock.tsx";

const READY_DIGEST: EveningDigestData = {
  status: "ready",
  day: "2026-12-09",
  generated_at: "2026-12-09T06:05:00Z", // 03:05 America/Sao_Paulo overnight build
  review_window_local: "18:30-19:00",
  counts: { total: 1, queued: 0, ready: 1, needs_manual_check: 0, drafts_ready: 1 },
  items: [
    {
      id: 7,
      entity_key: "coworking-demo",
      track: "coworking",
      title: "Коворкинг с переговорками",
      status: "ready",
      decision_summary: "Выбирай Workspace Hub: тихие будки и быстрый оптоволоконный канал.",
      options: [{ name: "Workspace Hub", price: "R$900/мес", summary: "4 будки", risk: "пробки в 18:00" }],
      next_action: { kind: "send_draft", text: "Отправь черновик администратору" },
      draft: { channel: "whatsapp", recipient: "Workspace Hub", body: "Olá! Quero agendar um day pass amanhã.", auto_send: false },
      evaluator_passed: true,
    },
  ],
  broken_reason: null,
};

describe("EveningDigestBlock (NIK-1021 Round 2)", () => {
  it("renders fail-closed unknown state when absent or unknown (never 0)", () => {
    for (const d of [undefined, UNKNOWN_EVENING_DIGEST]) {
      const html = renderToStaticMarkup(<EveningDigestBlock data={d} />);
      expect(html).toContain("is-unknown");
      expect(html).toContain(">?<");
      expect(html).not.toContain("0 в очереди");
    }
  });

  it("renders a quiet 1-line bar ONLY when genuinely empty (status=empty, total=0, items=[])", () => {
    const daytimeMs = Date.parse("2026-12-09T17:00:00Z");
    const empty: EveningDigestData = {
      ...READY_DIGEST,
      status: "empty",
      counts: { total: 0, queued: 0, ready: 0, needs_manual_check: 0, drafts_ready: 0 },
      items: [],
    };
    const html = renderToStaticMarkup(<EveningDigestBlock data={empty} nowMs={daytimeMs} />);
    expect(html).toContain("Личное: 0 в очереди");
    expect(html).toContain("Пусто");

    // status=ready or partial with empty items[] or mismatched counts.total MUST fail closed to "?" (never "0 в очереди"!)
    for (const corrupt of [
      { ...READY_DIGEST, status: "ready" as const, items: [] },
      { ...READY_DIGEST, status: "partial" as const, items: [] },
      { ...READY_DIGEST, counts: { ...READY_DIGEST.counts, total: 3 } },
    ]) {
      const badHtml = renderToStaticMarkup(<EveningDigestBlock data={corrupt} nowMs={daytimeMs} />);
      expect(badHtml).toContain("is-unknown");
      expect(badHtml).toContain(">?<");
      expect(badHtml).not.toContain("0 в очереди");
    }
  });

  it("re-validates generated_at freshness and America/Sao_Paulo day at render time", () => {
    // 2 days later during failed polling -> retained digest immediately degrades to unknown
    const twoDaysLaterMs = Date.parse("2026-12-11T17:00:00Z");
    const staleHtml = renderToStaticMarkup(<EveningDigestBlock data={READY_DIGEST} nowMs={twoDaysLaterMs} />);
    expect(staleHtml).toContain("is-unknown");
    expect(staleHtml).toContain("вечерний бриф устарел");
    expect(staleHtml).not.toContain("Workspace Hub");

    // Future-skewed generated_at (>60s ahead of nowMs) -> fails closed to unknown
    const beforeGenMs = Date.parse("2026-12-09T05:00:00Z");
    const futureHtml = renderToStaticMarkup(<EveningDigestBlock data={READY_DIGEST} nowMs={beforeGenMs} />);
    expect(futureHtml).toContain("is-unknown");
  });

  it("stays collapsed in Quarantine Mode before 18:30 America/Sao_Paulo", () => {
    // 14:00 America/Sao_Paulo = 17:00 UTC
    const daytimeMs = Date.parse("2026-12-09T17:00:00Z");
    const html = renderToStaticMarkup(<EveningDigestBlock data={READY_DIGEST} nowMs={daytimeMs} />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Личное · 1 в очереди (1 готово · 1 черн.)");
    expect(html).not.toContain("Workspace Hub");
  });

  it("auto-expands in Decision Mode at/after 18:30 America/Sao_Paulo with copy-only draft", () => {
    // 18:35 America/Sao_Paulo = 21:35 UTC
    const eveningMs = Date.parse("2026-12-09T21:35:00Z");
    const html = renderToStaticMarkup(<EveningDigestBlock data={READY_DIGEST} nowMs={eveningMs} />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Коворкинг с переговорками");
    expect(html).toContain("Workspace Hub");
    expect(html).toContain("Скопировать черновик (whatsapp)");
    expect(html).toContain("Ovis ничего не отправляет сам");
  });
});
