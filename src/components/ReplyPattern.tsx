import { useEffect, useState, type ReactNode } from "react";
import { LoaderCircle, RotateCcw } from "lucide-react";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { useT } from "../lib/i18n.ts";
import { Markdown } from "./Markdown.tsx";
import type { SkillMatcher } from "../lib/skillMentions.ts";
import "./ReplyPattern.css";

interface ReplyPatternProps {
  text: string;
  live: boolean;
  skills: SkillMatcher | null;
  children: ReactNode;
  footer: ReactNode;
}

/** Adapts the custom Reply Pattern. Only Replay uses the 900ms wait
 * and 4-character/24ms reveal; real agent updates remain immediate. Replay never sends input.
 */
export function ReplyPattern({ text, live, skills, children, footer }: ReplyPatternProps) {
  const t = useT();
  const reduce = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [playback, setPlayback] = useState<{ text: string; count: number } | null>(null);
  const replaying = !reduce && !live && playback?.text === text && playback.count < text.length;
  const count = replaying ? playback.count : text.length;
  useEffect(() => {
    if (!replaying) return;
    const id = window.setTimeout(() => {
      setPlayback(current => current === null ? null : { ...current, count: Math.min(current.count + 4, current.text.length) });
    }, count === 0 ? 900 : 24);
    return () => window.clearTimeout(id);
  }, [count, replaying, text]);
  const busy = live || replaying;
  return <div className="chat-reply-pattern" data-slot="message-content">
    {/* The permanent live region announces states, never individual text chunks. */}
    <span role="status" className="visually-hidden">{busy ? count === 0 ? t("Generating reply") : "" : t("Reply ready")}</span>
    <div className="chat-reply-bubble" data-slot="bubble" data-variant="ghost" aria-busy={busy}>
      <div data-slot="bubble-content">
        {replaying && count === 0
          ? <div className="chat-reply-marker" data-slot="marker"><LoaderCircle aria-hidden="true" /><span>{t("Generating reply")}</span></div>
          : <>{replaying ? <Markdown skills={skills}>{text.slice(0, count)}</Markdown> : children}{busy && <span className="chat-reply-cursor" aria-hidden="true" />}</>}
      </div>
    </div>
    {/* Keep the footer and button mounted throughout playback so keyboard focus survives. */}
    <div className="chat-turn-meta chat-agent-meta chat-reply-footer" data-slot="message-footer">
      {footer}
      {/* NIK-757: an icon like the other footer actions (DeepSeek Harness's footer is icons only) */}
      <button type="button" className="chat-meta-btn chat-reply-replay" disabled={live} aria-label={t("Replay")} title={t("Replay")} onClick={() => setPlayback({ text, count: 0 })}><RotateCcw aria-hidden="true" /></button>
    </div>
  </div>;
}
