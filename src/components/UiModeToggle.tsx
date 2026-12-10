import { Layers, Sparkles } from "lucide-react";

import "./UiModeToggle.css";

import { useT } from "../lib/i18n.ts";
import type { UiMode } from "../lib/settings.ts";

export interface UiModeToggleProps {
  uiMode: UiMode;
  onToggle: (next: UiMode) => void;
  compact?: boolean;
  className?: string;
}

/**
 * Clean 1-click toggle between DeepSeek Harness ("dsh") and Ovis "classic" UI mode.
 * Works both in the calm top header (`compact`) and in sidebars or settings bars.
 */
export function UiModeToggle({ uiMode, onToggle, compact = false, className }: UiModeToggleProps) {
  const t = useT();
  const isDsh = uiMode === "dsh";
  const nextMode: UiMode = isDsh ? "classic" : "dsh";
  const actionLabel = isDsh ? t("Switch to Classic UI") : t("Switch to DeepSeek UI");
  const modeLabel = isDsh ? t("DeepSeek UI") : t("Classic UI");
  const classes = [
    "ui-mode-toggle",
    compact ? "is-compact" : "",
    isDsh ? "is-dsh" : "is-classic",
    className ?? "",
  ].filter(Boolean).join(" ");

  return (
    <button
      type="button"
      className={classes}
      aria-label={actionLabel}
      title={actionLabel}
      data-ui-mode-active={uiMode}
      onClick={() => onToggle(nextMode)}
    >
      {isDsh ? <Sparkles className="ui-mode-toggle-icon" aria-hidden="true" /> : <Layers className="ui-mode-toggle-icon" aria-hidden="true" />}
      <span className="ui-mode-toggle-label">{modeLabel}</span>
    </button>
  );
}
