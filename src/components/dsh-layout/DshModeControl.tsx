import { useT } from "../../lib/i18n.ts";
import type { UiMode } from "../../lib/settings.ts";
import { DshMoonIcon, DshSunIcon, DshUiModeIcon } from "./DshIcons.tsx";

export type LayoutUiMode = UiMode;

export interface DshModeControlProps {
  uiMode: LayoutUiMode;
  onToggle: (next: LayoutUiMode) => void;
  compact?: boolean;
  className?: string;
}

/**
 * 1-click UI shell mode switch (`"dsh"` <-> `"classic"`).
 * Stays mounted in the header in both modes so users and QA can switch cleanly in 1 click.
 */
export function DshModeControl({ uiMode, onToggle, compact = false, className }: DshModeControlProps) {
  const t = useT();
  const isDsh = uiMode === "dsh";
  const next: LayoutUiMode = isDsh ? "classic" : "dsh";
  const label = isDsh ? t("Switch to Classic UI") : t("Switch to DeepSeek UI");
  return (
    <button
      type="button"
      className={`dsh-ui-mode-btn${compact ? " is-compact" : ""}${isDsh ? " is-dsh" : " is-classic"}${className ? ` ${className}` : ""}`}
      data-testid="header-ui-mode-toggle"
      data-ui-mode-active={uiMode}
      data-ui-mode-target={next}
      aria-pressed={isDsh}
      aria-label={label}
      title={label}
      onClick={() => onToggle(next)}
    >
      <DshUiModeIcon size={compact ? 14 : 13} />
      <span className="dsh-ui-mode-label">{isDsh ? "DSH" : "Classic"}</span>
    </button>
  );
}

export interface DshThemeButtonProps {
  resolvedTheme: "dark" | "light";
  onToggleTheme: () => void;
  compact?: boolean;
}

/** 1-click Light / Dark theme toggle for the DSH sidebar footer and rail. */
export function DshThemeButton({ resolvedTheme, onToggleTheme, compact = false }: DshThemeButtonProps) {
  const isDark = resolvedTheme === "dark";
  const label = isDark ? "Switch to light theme" : "Switch to dark theme";
  return (
    <button
      type="button"
      className={`dsh-footer-icon-btn${compact ? " is-rail" : ""}`}
      data-testid="sidebar-theme-toggle"
      aria-label={label}
      title={label}
      onClick={onToggleTheme}
    >
      {isDark ? <DshSunIcon size={compact ? 17 : 15} /> : <DshMoonIcon size={compact ? 17 : 15} />}
    </button>
  );
}
