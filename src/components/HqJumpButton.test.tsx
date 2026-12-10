import { describe, expect, it } from "bun:test";
import type { Machine } from "../../shared/machines.ts";
import { findHqFleetSummary, pickHqLaunchMachine } from "./HqJumpButton.tsx";

function mockMachine(panes: Array<{ paneId: string; tabId: string; wsId: string; tabLabel: string; wsLabel: string; agent?: string | null; status: "working" | "blocked" | "done" | "idle" }>): Machine {
  const wsSeen = new Map<string, { workspace_id: string; label: string; active_tab_id: string; agent_status: "done"; focused: false; number: number; pane_count: 1; tab_count: 1 }>();
  const tabs = panes.map((p, idx) => {
    if (!wsSeen.has(p.wsId)) {
      wsSeen.set(p.wsId, {
        workspace_id: p.wsId,
        label: p.wsLabel,
        active_tab_id: p.tabId,
        agent_status: "done",
        focused: false,
        number: idx + 1,
        pane_count: 1,
        tab_count: 1,
      });
    }
    return {
      tab_id: p.tabId,
      workspace_id: p.wsId,
      label: p.tabLabel,
      agent_status: p.status,
      focused: false,
      number: idx + 1,
      pane_count: 1,
    };
  });
  return {
    id: "local",
    name: "Host",
    kind: "local",
    enabled: true,
    state: "connected",
    error: null,
    snapshot: {
      herdr_version: "1.0.0",
      protocol_version: 1,
      workspaces: [...wsSeen.values()],
      tabs,
      panes: panes.map((p) => ({
        pane_id: p.paneId,
        tab_id: p.tabId,
        agent: p.agent === undefined ? "agy" : p.agent,
        agent_status: p.status,
        focused: false,
        revision: 1,
      })),
    },
  } as unknown as Machine;
}

describe("findHqFleetSummary", () => {
  it("returns null target when no HQ tab exists", () => {
    const m = mockMachine([
      { paneId: "w1:p1", tabId: "w1:t1", wsId: "w1", tabLabel: "seo-orchestrator", wsLabel: "SEO", status: "working" },
    ]);
    const summary = findHqFleetSummary([m]);
    expect(summary.target).toBeNull();
    expect(summary.working).toBe(1);
    expect(summary.blocked).toBe(0);
  });

  it("finds master-orchestrator and excludes HQ itself from blocked/working counts", () => {
    const m = mockMachine([
      { paneId: "w0:p1", tabId: "w0:t1", wsId: "w0", tabLabel: "master-orchestrator", wsLabel: "HQ", status: "working" },
      { paneId: "w1:p1", tabId: "w1:t1", wsId: "w1", tabLabel: "seo-orchestrator", wsLabel: "SEO", status: "working" },
      { paneId: "w2:p1", tabId: "w2:t1", wsId: "w2", tabLabel: "wa-inbox", wsLabel: "WhatsApp", status: "blocked" },
      { paneId: "w3:p1", tabId: "w3:t1", wsId: "w3", tabLabel: "alpha-client", wsLabel: "ALPHA", status: "done" },
      { paneId: "w4:p1", tabId: "w4:t1", wsId: "w4", tabLabel: "shell", wsLabel: "Shell", agent: null, status: "idle" },
    ]);
    const summary = findHqFleetSummary([m]);
    expect(summary.target).toEqual({ machineId: "local", paneId: "w0:p1", label: "master-orchestrator" });
    expect(summary.working).toBe(1);
    expect(summary.blocked).toBe(1);
    expect(summary.total).toBe(3);
  });

  it("falls back to workspace labeled HQ after a rollover renames the tab", () => {
    const m = mockMachine([
      { paneId: "w0:p9", tabId: "w0:t9", wsId: "w0", tabLabel: "hq-rolled", wsLabel: "HQ", status: "done" },
      { paneId: "w1:p1", tabId: "w1:t1", wsId: "w1", tabLabel: "beta-ops", wsLabel: "Beta", status: "blocked" },
    ]);
    const summary = findHqFleetSummary([m]);
    expect(summary.target?.paneId).toBe("w0:p9");
    expect(summary.blocked).toBe(1);
  });
});

describe("pickHqLaunchMachine", () => {
  it("prefers connected local machine, falls back to connected remote, and returns null when none connected", () => {
    const remote = { ...mockMachine([]), id: "remote-1", kind: "remote", state: "connected" } as unknown as Machine;
    const localConnected = mockMachine([]);
    const localOffline = { ...mockMachine([]), state: "offline" } as unknown as Machine;

    expect(pickHqLaunchMachine([remote, localConnected])?.id).toBe("local");
    expect(pickHqLaunchMachine([localOffline, remote])?.id).toBe("remote-1");
    expect(pickHqLaunchMachine([localOffline])).toBeNull();
  });
});
