import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Compass } from "lucide-react";

import type { Machine } from "../../shared/machines.ts";
import { createWorkspace } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";
import { useMachineSessions } from "../lib/machineSessionContext.tsx";
import "./HqJumpButton.css";

export interface HqTarget {
  machineId: string;
  paneId: string;
  label: string;
}

export interface HqFleetSummary {
  target: HqTarget | null;
  blocked: number;
  working: number;
  total: number;
}

const HQ_NAME_RE = /^(?:master-orchestrator(?:-[a-z0-9_-]*)?|chief-of-staff|hq)$/i;
const HQ_WORKSPACE_RE = /^hq$/i;
const HQ_BOOT_PROMPT =
  "Stand ready as the HQ Orchestrator across all open workspaces. Summarize active, idle, and blocked sessions concisely.";

/**
 * Picks the best connected machine to boot HQ on when no HQ pane is currently open.
 * Prefers the local host, then the first connected remote machine.
 */
export function pickHqLaunchMachine(machines: readonly Machine[]): Machine | null {
  const localConnected = machines.find((m) => m.id === "local" && m.state === "connected");
  if (localConnected) return localConnected;
  return machines.find((m) => m.state === "connected") ?? null;
}

/**
 * Resolves the live Master Orchestrator (HQ) pane across all connected machines and counts
 * active/blocked fleet panes excluding HQ itself. Survives auto-rollover pane replacements
 * because resolution follows tab/workspace identity rather than a hardcoded pane ID.
 */
export function findHqFleetSummary(machines: readonly Machine[]): HqFleetSummary {
  let primary: HqTarget | null = null;
  let fallback: HqTarget | null = null;
  const allAgentPanes: Array<{ machineId: string; paneId: string; status: string }> = [];

  for (const machine of machines) {
    const snap = machine.snapshot;
    if (!snap) continue;
    const wsById = new Map(snap.workspaces.map((ws) => [ws.workspace_id, ws]));
    const tabById = new Map(snap.tabs.map((tab) => [tab.tab_id, tab]));

    for (const pane of snap.panes) {
      const tab = tabById.get(pane.tab_id);
      const ws = tab ? wsById.get(tab.workspace_id) : undefined;
      const tabLabel = (tab?.label ?? "").trim();
      const paneLabel = (pane.label ?? "").trim();
      const wsLabel = (ws?.label ?? "").trim();

      const matchesName = HQ_NAME_RE.test(tabLabel) || HQ_NAME_RE.test(paneLabel);
      const matchesWorkspace = HQ_WORKSPACE_RE.test(wsLabel);

      if (matchesName && primary === null) {
        primary = { machineId: machine.id, paneId: pane.pane_id, label: tabLabel || paneLabel || "HQ" };
      } else if (matchesWorkspace && fallback === null) {
        fallback = { machineId: machine.id, paneId: pane.pane_id, label: tabLabel || wsLabel || "HQ" };
      }

      if (pane.agent) {
        allAgentPanes.push({ machineId: machine.id, paneId: pane.pane_id, status: pane.agent_status });
      }
    }
  }

  const target = primary ?? fallback;
  let blocked = 0;
  let working = 0;
  let total = 0;
  for (const entry of allAgentPanes) {
    if (target && entry.machineId === target.machineId && entry.paneId === target.paneId) continue;
    total += 1;
    if (entry.status === "blocked") blocked += 1;
    else if (entry.status === "working") working += 1;
  }

  return { target, blocked, working, total };
}

interface HqJumpButtonProps {
  machines: readonly Machine[];
  selectedMachineId: string;
  selectedPaneId: string | null;
  watching?: boolean;
  onJump: (machineId: string, paneId: string, lens?: "chat" | "terminal") => void;
  onAgentStarted?: (machineId: string, paneId: string) => void;
}

/**
 * Permanent 1-tap header shortcut to the Master Orchestrator (HQ) tab with live blocked/working
 * counts across the rest of the fleet. Stays visible even if HQ is closed so 1 tap respawns it.
 * Cmd/Ctrl+Shift+H jumps to (or starts) HQ from anywhere outside xterm.
 */
export function HqJumpButton({ machines, selectedMachineId, selectedPaneId, watching = false, onJump, onAgentStarted }: HqJumpButtonProps) {
  const t = useT();
  const machineSessions = useMachineSessions();
  const fleet = useMemo(() => findHqFleetSummary(machines), [machines]);
  const launchMachine = useMemo(() => pickHqLaunchMachine(machines), [machines]);
  const target = fleet.target;
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);

  const activate = useCallback(async () => {
    if (target !== null) {
      onJump(target.machineId, target.paneId, "chat");
      return;
    }
    if (watching || launchMachine === null || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      const connection = machineSessions?.peek(launchMachine.id)?.connection ?? null;
      const created = await createWorkspace(
        {
          cwd: "~",
          label: "HQ",
          agent: { kind: "agy", name: "master-orchestrator" },
          first_message: HQ_BOOT_PROMPT,
          ...(connection ? { first_message_connection: connection } : {}),
        },
        launchMachine.id,
      );
      if (created.agent_started) onAgentStarted?.(launchMachine.id, created.pane_id);
      onJump(launchMachine.id, created.pane_id, "chat");
    } catch (error) {
      console.error("Failed to start HQ:", error);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [target, watching, launchMachine, machineSessions, onAgentStarted, onJump]);

  useEffect(() => {
    if (target === null && (watching || launchMachine === null)) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.code === "KeyH") {
        const el = event.target instanceof Element ? event.target : null;
        if (el?.closest(".xterm")) return;
        event.preventDefault();
        event.stopPropagation();
        void activate();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [target, watching, launchMachine, activate]);

  if (target === null && launchMachine === null) return null;

  const isCurrent = target !== null && selectedMachineId === target.machineId && selectedPaneId === target.paneId;
  const isOffline = target === null;
  const parts: string[] = [starting ? t("Starting HQ…") : isOffline ? t("Start HQ") : t("Jump to HQ")];
  if (fleet.blocked > 0) parts.push(t("{n} blocked", { n: fleet.blocked }));
  if (fleet.working > 0) parts.push(t("{n} working", { n: fleet.working }));
  const title = `${parts.join(" · ")} (⌘⇧H)`;

  return (
    <button
      type="button"
      className={`hq-jump-button${isCurrent ? " is-current" : ""}${isOffline ? " is-offline" : ""}${starting ? " is-starting" : ""}${fleet.blocked > 0 ? " has-blocked" : ""}`}
      aria-current={isCurrent ? "page" : undefined}
      aria-busy={starting || undefined}
      disabled={starting || (isOffline && watching)}
      aria-label={title}
      title={title}
      onClick={() => void activate()}
    >
      <Compass className="hq-jump-icon" aria-hidden="true" />
      <span className="hq-jump-label">HQ</span>
      {fleet.blocked > 0 && (
        <span className="hq-jump-badge is-blocked" aria-hidden="true">{fleet.blocked}</span>
      )}
      {fleet.working > 0 && (
        <span className="hq-jump-badge is-working" aria-hidden="true">
          <span className="hq-jump-dot" />
          {fleet.working}
        </span>
      )}
    </button>
  );
}
