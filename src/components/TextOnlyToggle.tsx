import { LetterText } from "lucide-react";
import { useSettings } from "../lib/settings.ts";
import { useT } from "../lib/i18n.ts";
import "./TextOnlyToggle.css";

/**
 * Text only (NIK-706): one icon in the header, pressed while the chat shows only what was said.
 * The pick was option 1, "Icon button" (~/ui-picks/ovis/2026-11-18-text-only-toggle.md, 18 Nov
 * 2026), shadcn's Toggle: a pressed icon, as the Codex app's own view toggles sit in its header.
 */
export function TextOnlyToggle() {
  const t = useT();
  const { settings, update } = useSettings();
  return <button type="button" className="icon-button text-only-toggle" aria-pressed={settings.textOnly}
    aria-label={t("Text only")} title={t(settings.textOnly ? "Text only: on. Show tool and command rows" : "Text only")}
    onClick={() => update({ textOnly: !settings.textOnly })}>
    <LetterText aria-hidden="true" />
  </button>;
}
