import type { HeaderCrumb } from "../../lib/headerCrumb.ts";
import { AgentMark } from "../AgentMark.tsx";

export interface DshHeaderTitleProps {
  crumb: HeaderCrumb;
  title: string;
  agent: string | null;
}

/**
 * Calm DeepSeek Harness header breadcrumb (`ConversationSessionHeader` parity):
 * `[machine /] [workspace /] title` with zero colored status dot next to the tab name.
 * Preserves `.context` and `.context-title-text` so Ovis mobile header width checks work identically.
 */
export function DshHeaderTitle({ crumb, title, agent }: DshHeaderTitleProps) {
  const showWorkspaceCrumb = crumb.workspace.trim() !== "" && crumb.workspace.trim() !== title.trim();

  return (
    <div className="context dsh-header-context" title={crumb.tooltip}>
      <nav className="dsh-crumbs" aria-label={crumb.place}>
        {crumb.showMachine && (
          <span className="dsh-crumb-seg dsh-crumb-machine">
            <span className="dsh-crumb">{crumb.machine}</span>
            <span className="dsh-crumb-sep" aria-hidden="true">/</span>
          </span>
        )}
        {showWorkspaceCrumb && (
          <span className="dsh-crumb-seg dsh-crumb-workspace">
            <span className="dsh-crumb">{crumb.workspace}</span>
            <span className="dsh-crumb-sep" aria-hidden="true">/</span>
          </span>
        )}
        <span className="context-title dsh-crumb-current">
          {agent && (
            <span className="dsh-header-agent-mark" aria-hidden="true">
              <AgentMark agent={agent} size={16} />
            </span>
          )}
          <span className="context-title-text">{title}</span>
        </span>
      </nav>
    </div>
  );
}
