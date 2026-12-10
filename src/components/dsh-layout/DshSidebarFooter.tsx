import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";

import { useT } from "../../lib/i18n.ts";
import { UsageMeters } from "../UsageMeters.tsx";
import { DshEllipsisIcon, DshSettingsIcon, DshSignOutIcon, DshUiModeIcon } from "./DshIcons.tsx";
import { DshThemeButton } from "./DshModeControl.tsx";

export interface DshSidebarFooterProps {
  isRail: boolean;
  resolvedTheme: "dark" | "light";
  installed: boolean;
  canInstall: boolean;
  installHelp: string;
  onInstall: () => Promise<void>;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onSwitchToClassic: () => void;
  onSignOut: (() => Promise<void>) | null;
}

/**
 * Bottom Settings / Account-style footer for DeepSeek Harness mode (`SidebarRoot.module.css`
 * `.footArea` + `SettingsRoot.module.css` `.triggerRow` + `AccountMenu.module.css` parity).
 * Keeps the primary button's accessible name `"Settings"` for keyboard users and QA automation,
 * while tucking secondary account/install/UI-mode controls into a clean upward popover menu so
 * the sidebar foot stays uncluttered like `dsh web`.
 */
export function DshSidebarFooter({
  isRail,
  resolvedTheme,
  installed,
  canInstall,
  installHelp,
  onInstall,
  onOpenSettings,
  onToggleTheme,
  onSwitchToClassic,
  onSignOut,
}: DshSidebarFooterProps) {
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [installHelpOpen, setInstallHelpOpen] = useState(false);
  const footerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (footerRef.current && !footerRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (isRail) setMenuOpen(false);
  }, [isRail]);

  return (
    <footer className="sidebar-footer dsh-foot-area" ref={footerRef}>
      {!installed && !canInstall && installHelpOpen && !isRail && (
        <p className="sidebar-install-help dsh-install-help" role="status">{installHelp}</p>
      )}
      {menuOpen && !isRail && (
        <div className="dsh-footer-menu" role="menu" aria-label={t("More")}>
          <button
            type="button"
            role="menuitem"
            className="dsh-footer-menu-item"
            onClick={() => { setMenuOpen(false); onOpenSettings(); }}
          >
            <span className="dsh-footer-menu-icon" aria-hidden="true"><DshSettingsIcon size={16} /></span>
            <span className="dsh-footer-menu-label">{t("Settings")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="dsh-footer-menu-item"
            onClick={() => { setMenuOpen(false); onSwitchToClassic(); }}
          >
            <span className="dsh-footer-menu-icon" aria-hidden="true"><DshUiModeIcon size={16} /></span>
            <span className="dsh-footer-menu-label">{t("Switch to Classic UI")}</span>
          </button>
          {!installed && (
            <button
              type="button"
              role="menuitem"
              className="dsh-footer-menu-item"
              onClick={() => {
                setMenuOpen(false);
                if (canInstall) void onInstall();
                else setInstallHelpOpen((current) => !current);
              }}
            >
              <span className="dsh-footer-menu-icon" aria-hidden="true"><Download size={16} strokeWidth={1.5} /></span>
              <span className="dsh-footer-menu-label">{t("Install app")}</span>
            </button>
          )}
          {onSignOut !== null && (
            <>
              <div className="dsh-footer-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="dsh-footer-menu-item is-danger"
                onClick={() => { setMenuOpen(false); void onSignOut(); }}
              >
                <span className="dsh-footer-menu-icon" aria-hidden="true"><DshSignOutIcon size={16} /></span>
                <span className="dsh-footer-menu-label">{t("Sign out")}</span>
              </button>
            </>
          )}
        </div>
      )}
      <div className="sidebar-footer-row dsh-footer-trigger-row">
        <button
          type="button"
          className="btn btn-ghost sidebar-footer-action sidebar-footer-settings is-dsh-settings"
          aria-label={t("Settings")}
          title={t("Settings (⌘⇧,)")}
          onClick={onOpenSettings}
        >
          <span className="dsh-footer-avatar" aria-hidden="true">
            <DshSettingsIcon size={isRail ? 18 : 15} />
          </span>
          <span className="dsh-footer-settings-label">{t("Settings")}</span>
        </button>
        <UsageMeters />
        <div className="dsh-footer-controls">
          <DshThemeButton resolvedTheme={resolvedTheme} onToggleTheme={onToggleTheme} compact={isRail} />
          {!isRail && (
            <button
              type="button"
              className={`dsh-footer-icon-btn${menuOpen ? " is-open" : ""}`}
              data-testid="sidebar-footer-more"
              aria-label={t("More")}
              title={t("More")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((current) => !current)}
            >
              <DshEllipsisIcon size={14} />
            </button>
          )}
        </div>
      </div>
    </footer>
  );
}
