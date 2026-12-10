import { useState } from "react";
import {
  brazilLocalClock,
  EVENING_GRACE_MAX_AGE_SEC,
  EVENING_MAX_AGE_SEC,
  MAX_CLOCK_SKEW_SEC,
  UNKNOWN_EVENING_DIGEST,
  type EveningDigestData,
  type EveningDigestItem,
} from "../../shared/executive-state.ts";
import { copyText } from "../lib/clipboard.ts";
import "./EveningDigestBlock.css";

/*
 * Sibling Personal-Ops Evening Brief card (NIK-1019 + NIK-1021), rendered under <TodayBlock />.
 * Consumes ~/.cache/screenwatch/evening/YYYY-MM-DD.json via ProjectBoardData.eveningDigest without
 * touching daily-view's strict 3-line contract.
 * - 08:00-18:29 America/Sao_Paulo: collapsed trust pill when items exist (Quarantine Mode).
 * - 18:30+ America/Sao_Paulo: auto-expanded decision cards with copy-only drafts (Decision Mode).
 * - Empty: compact 1-line bar. Missing/corrupt/stale: fail-closed hollow "?" (never 0).
 */

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isFiniteInt = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0;

export function isEveningReviewWindow(nowMs = Date.now()): boolean {
  if (!Number.isFinite(nowMs)) return false;
  return brazilLocalClock(nowMs).minutesOfDay >= 18 * 60 + 30;
}

export function eveningDigestShown(data: EveningDigestData | undefined, nowMs: number): EveningDigestData {
  if (!data || data.status === "unknown" || !Number.isFinite(nowMs)) return data ?? UNKNOWN_EVENING_DIGEST;
  if (typeof data.day !== "string" || !ISO_DAY_RE.test(data.day) || typeof data.generated_at !== "string") {
    return { ...UNKNOWN_EVENING_DIGEST, review_window_local: data.review_window_local || "18:30-19:00", broken_reason: "некорректная дата брифа" };
  }
  const genMs = Date.parse(data.generated_at);
  if (!Number.isFinite(genMs)) {
    return { ...UNKNOWN_EVENING_DIGEST, day: data.day, review_window_local: data.review_window_local || "18:30-19:00", broken_reason: "нет метки времени" };
  }
  const ageSec = (nowMs - genMs) / 1000;
  const clock = brazilLocalClock(nowMs);
  const dayValid =
    data.day === clock.day ||
    (data.day === clock.yesterday && clock.minutesOfDay <= 3 * 60 + 15 && ageSec <= EVENING_GRACE_MAX_AGE_SEC);
  if (!dayValid || ageSec > EVENING_MAX_AGE_SEC || ageSec < -MAX_CLOCK_SKEW_SEC) {
    return {
      ...UNKNOWN_EVENING_DIGEST,
      day: data.day,
      generated_at: data.generated_at,
      review_window_local: data.review_window_local || "18:30-19:00",
      broken_reason: "вечерний бриф устарел",
    };
  }
  const c = data.counts;
  if (!c || !isFiniteInt(c.total) || !isFiniteInt(c.ready) || !isFiniteInt(c.drafts_ready) || !Array.isArray(data.items)) {
    return UNKNOWN_EVENING_DIGEST;
  }
  if (data.status === "empty") {
    if (c.total !== 0 || data.items.length !== 0) return UNKNOWN_EVENING_DIGEST;
    return data;
  }
  if (data.status === "partial" || data.status === "ready") {
    if (c.total <= 0 || data.items.length === 0 || data.items.length !== c.total) {
      return {
        ...UNKNOWN_EVENING_DIGEST,
        day: data.day,
        generated_at: data.generated_at,
        review_window_local: data.review_window_local || "18:30-19:00",
        broken_reason: "повреждён список задач брифа",
      };
    }
    return data;
  }
  return UNKNOWN_EVENING_DIGEST;
}

const TRACK_LABELS: Record<string, string> = {
  housing: "Жильё",
  coworking: "Коворкинг",
  order_errand: "Заказы",
  health_question: "Здоровье",
  general_admin: "Личное",
};

function CopyDraftButton({ text, channel }: { text: string; channel: string }) {
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    const ok = await copyText(text);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1500);
  };
  return <button
    type="button"
    className="evening-copy"
    onClick={() => void onCopy()}
    title="Только копирование: Ovis никогда не отправляет автоматически"
  >
    {copied ? "Скопировано ✓" : `⧉ Скопировать черновик (${channel})`}
  </button>;
}

function DigestItemCard({ item }: { item: EveningDigestItem }) {
  const trackLabel = TRACK_LABELS[item.track] ?? item.track;
  const isReady = item.status === "ready";
  const hasDraft = item.draft.channel !== "none" && item.draft.body.trim().length > 0;
  return <li className="evening-item">
    <div className="evening-item-head">
      <span className="evening-track">{trackLabel}</span>
      <span className="evening-item-title">{item.title}</span>
      <span className={`today-pill is-${isReady ? "ok" : "waiting"}`}>
        <span className="today-dot" aria-hidden="true" />
        {isReady ? "Готово" : item.status === "queued" ? "В очереди" : "Проверить"}
      </span>
    </div>
    {item.decision_summary && <p className="evening-summary">{item.decision_summary}</p>}
    {item.next_action.text && <p className="evening-next"><b>Действие:</b> {item.next_action.text}</p>}
    {item.options.length > 0 && <details className="evening-options">
      <summary>Варианты ({item.options.length})</summary>
      <ul className="evening-opt-list">
        {item.options.map((opt, idx) => <li key={`${opt.name}-${idx}`} className="evening-opt">
          <div className="evening-opt-row">
            <strong>{opt.name}</strong>
            {opt.price && <span className="evening-opt-price">{opt.price}</span>}
          </div>
          {opt.summary && <div className="evening-opt-desc">{opt.summary}</div>}
          {opt.risk && <div className="evening-opt-risk">Риск: {opt.risk}</div>}
        </li>)}
      </ul>
    </details>}
    {hasDraft && <div className="evening-draft">
      <CopyDraftButton text={item.draft.body} channel={item.draft.channel} />
      {item.draft.recipient && <span className="evening-recipient">→ {item.draft.recipient}</span>}
    </div>}
  </li>;
}

export function EveningDigestBlock({
  data,
  nowMs = Date.now(),
}: {
  data: EveningDigestData | undefined;
  nowMs?: number;
}) {
  const digest = eveningDigestShown(data, nowMs);
  const defaultOpen = digest.items.length > 0 && isEveningReviewWindow(nowMs);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const expanded = userOpen ?? defaultOpen;

  if (digest.status === "unknown") {
    return <section className="evening-card is-unknown" aria-label="Вечерний бриф 18:30">
      <div className="evening-head">
        <span className="evening-title">Вечер {digest.review_window_local}</span>
        <span className="evening-sub">{digest.broken_reason ?? "нет данных"}</span>
        <span className="today-pill is-unknown"><span className="today-dot" aria-hidden="true" />?</span>
      </div>
    </section>;
  }

  if (digest.status === "empty") {
    return <section className="evening-card is-empty" aria-label="Вечерний бриф 18:30">
      <div className="evening-head">
        <span className="evening-title">Вечер {digest.review_window_local}</span>
        <span className="evening-sub">Личное: 0 в очереди</span>
        <span className="evening-badge-muted">Пусто</span>
      </div>
    </section>;
  }

  const total = digest.counts.total ?? digest.items.length;
  const ready = digest.counts.ready ?? 0;
  const drafts = digest.counts.drafts_ready ?? 0;

  return <section className="evening-card" aria-label="Вечерний бриф 18:30">
    <button
      type="button"
      className="evening-toggle"
      aria-expanded={expanded}
      onClick={() => setUserOpen(!expanded)}
    >
      <span className="evening-title">Вечер {digest.review_window_local}</span>
      <span className="evening-sub">
        Личное · {total} в очереди ({ready} готово{drafts > 0 ? ` · ${drafts} черн.` : ""})
      </span>
      <span className="evening-caret" aria-hidden="true">{expanded ? "▴" : "▾"}</span>
    </button>
    {expanded && <div className="evening-body">
      <ul className="evening-items">
        {digest.items.map((item) => <DigestItemCard key={String(item.id)} item={item} />)}
      </ul>
      <p className="evening-note">Черновики только для копирования — Ovis ничего не отправляет сам.</p>
    </div>}
  </section>;
}
