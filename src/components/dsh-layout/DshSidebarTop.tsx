import { DshNewWorkspaceIcon, DshPanelLeftIcon, DshSearchIcon } from "./DshIcons.tsx";

export interface DshSidebarTopProps {
  collapsed: boolean;
  drawer: boolean;
  toggleLabel: string;
  toggleTitle: string;
  newWorkspaceLabel: string;
  searchLabel: string;
  shortcutText?: string;
  canCreate: boolean;
  onToggleSidebar: () => void;
  onNewWorkspace: () => void;
  onSearch: () => void;
}

/**
 * Top section of the DeepSeek Harness sidebar (`SidebarRoot.tsx` `.logoRow` + `.newSessionRow` parity):
 * - Wide / Drawer: Brand mark + Ovis wordmark + 28x28 collapse button, followed by the 38px elevated
 *   "New workspace" action bar with 12px radius (`--dsw-radius-md`).
 * - Collapsed 56px desktop rail: 36x36 brand mark that reveals the expand panel icon on hover,
 *   36x36 New workspace icon button, and 36x36 Search/Filter icon button.
 */
export function DshSidebarTop({
  collapsed,
  drawer,
  toggleLabel,
  toggleTitle,
  newWorkspaceLabel,
  searchLabel,
  shortcutText,
  canCreate,
  onToggleSidebar,
  onNewWorkspace,
  onSearch,
}: DshSidebarTopProps) {
  const wide = drawer || !collapsed;

  const brandIdentity = (
    <span className="dsh-brand-identity" aria-hidden={canCreate ? "true" : undefined}>
      <img
        src="/icons/icon-192.png?v=sheep1"
        alt=""
        width="24"
        height="24"
        className="dsh-brand-mark"
      />
      <span className="dsh-brand-wordmark">Ovis</span>
    </span>
  );

  return (
    <div className={`dsh-sidebar-top${wide ? " is-wide" : " is-rail"}`}>
      <div className="dsh-logo-row">
        {wide && (canCreate ? (
          <button
            type="button"
            className="dsh-brand-btn"
            aria-label={newWorkspaceLabel}
            title={shortcutText ? `${newWorkspaceLabel} (${shortcutText})` : newWorkspaceLabel}
            onClick={onNewWorkspace}
          >
            {brandIdentity}
          </button>
        ) : (
          <span className="dsh-brand-btn is-static">{brandIdentity}</span>
        ))}
        <button
          type="button"
          data-sidebar-toggle=""
          className="dsh-sidebar-icon-btn dsh-collapse-toggle"
          aria-label={toggleLabel}
          title={toggleTitle}
          onClick={onToggleSidebar}
        >
          {!wide && (
            <span className="dsh-rail-mark" aria-hidden="true">
              <img
                src="/icons/icon-192.png?v=sheep1"
                alt=""
                width="24"
                height="24"
                className="dsh-brand-mark"
              />
            </span>
          )}
          <DshPanelLeftIcon className="dsh-panel-glyph" size={wide ? 16 : 18} />
        </button>
      </div>

      {canCreate && (
        <div className="dsh-new-workspace-row">
          <button
            type="button"
            className="dsh-new-workspace-btn"
            aria-label={newWorkspaceLabel}
            title={shortcutText ? `${newWorkspaceLabel} (${shortcutText})` : newWorkspaceLabel}
            onClick={onNewWorkspace}
          >
            <span className="dsh-new-workspace-mask">
              <span className="dsh-new-workspace-content">
                <DshNewWorkspaceIcon size={wide ? 14 : 18} />
                {wide && <span className="dsh-new-workspace-label">{newWorkspaceLabel}</span>}
              </span>
            </span>
            {wide && shortcutText && (
              <span className="dsh-new-workspace-shortcut" aria-hidden="true">
                {shortcutText}
              </span>
            )}
          </button>
        </div>
      )}

      {!wide && (
        <div className="dsh-rail-actions">
          <button
            type="button"
            className="dsh-sidebar-icon-btn"
            aria-label={searchLabel}
            title={searchLabel}
            onClick={onSearch}
          >
            <DshSearchIcon size={18} />
          </button>
        </div>
      )}
    </div>
  );
}
