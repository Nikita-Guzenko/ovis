import { Square, Volume2 } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useT } from "../lib/i18n.ts";
import { attachReadAloudAudio, playReply, resumeReadAloud, speechText, stopReadAloud, useReadAloudState } from "../lib/readAloud.ts";
import "./ReplyAudio.css";

interface ReplyAudioProps { id: string; scope: string; text: string }
/** ChatGPT reply speaker; shadcn ghost-button focus/disabled semantics use Ovis tokens. */
export function ReplyAudio({ id, scope, text }: ReplyAudioProps): React.JSX.Element | null {
  const t = useT();
  const state = useReadAloudState();
  const host = useRef<HTMLSpanElement>(null);
  const selected = state.owner === id;
  useLayoutEffect(() => {
    if (selected && host.current) attachReadAloudAudio(host.current);
  }, [selected]);
  useLayoutEffect(() => () => { stopReadAloud(id); }, [id]);
  if (!speechText(text)) return null;
  const stop = selected && state.status !== "error";
  return <span className="reply-audio">
    <button type="button" className="chat-meta-btn reply-audio-button" aria-label={stop ? t("Stop audio") : t("Listen with Lewis")}
      onClick={() => stop ? stopReadAloud(id) : playReply(id, scope, text)}>
      {stop ? <Square aria-hidden="true" /> : <Volume2 aria-hidden="true" />}<span>{stop ? t("Stop audio") : t("Listen with Lewis")}</span>
    </button>
    {selected && <span className="reply-audio-playback">
      {state.status === "loading" && <span role="status">{t("Preparing audio…")}</span>}
      <span className="reply-audio-native" ref={host} hidden={state.status === "loading" || state.status === "error"} />
      {state.blocked && <button type="button" className="chat-meta-btn" onClick={resumeReadAloud}>{t("Tap to play")}</button>}
      {state.failed && <span role="alert">{t("Audio failed. Tap Listen to retry.")}</span>}
    </span>}
  </span>;
}
