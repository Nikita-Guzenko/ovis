import { Volume2, VolumeX } from "lucide-react";
import { useEffect } from "react";
import { useT } from "../lib/i18n.ts";
import { readAloudSupported, setReadAloudEnabled, useReadAloudState } from "../lib/readAloud.ts";
import "./ReadAloudButton.css";

/** ChatGPT's response speaker, with shadcn Toggle's pressed semantics and Ovis's icon tokens. */
export function ReadAloudButton({ onFailure }: { onFailure: (message: string) => void }): React.JSX.Element {
  const t = useT();
  const { enabled, failed } = useReadAloudState();
  const supported = readAloudSupported();
  const label = !supported ? t("This browser cannot read replies aloud")
    : failed ? t("Playback failed. Tap to enable read aloud again.")
    : enabled ? t("Stop reading replies aloud") : t("Read new replies aloud");
  useEffect(() => {
    if (failed) onFailure(t("Playback failed. Tap to enable read aloud again."));
  }, [failed, onFailure, t]);
  return <button type="button" className="icon-button read-aloud-button" aria-label={label} title={label}
    aria-pressed={enabled} disabled={!supported} onClick={() => setReadAloudEnabled(!enabled, t("Read aloud is on."))}>
    {enabled ? <Volume2 aria-hidden="true" /> : <VolumeX aria-hidden="true" />}
  </button>;
}
