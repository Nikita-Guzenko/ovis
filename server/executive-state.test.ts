import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  parseEveningDigest,
  parseExecutiveState,
  readEveningDigest,
  readExecutiveState,
  UNKNOWN_EVENING_DIGEST,
  UNKNOWN_EXECUTIVE_STATE,
} from "./executive-state.ts";
import { UNKNOWN_EVENING_SUMMARY } from "../shared/executive-state.ts";
import { ProjectBoardService } from "./project-board.ts";
import { UNKNOWN_STATUS } from "./status-board.ts";
import { UNKNOWN_DAILY_VIEW } from "./daily-view.ts";

const NOW_MS = Date.parse("2026-12-09T18:00:00Z"); // 15:00 America/Sao_Paulo
const NOW_SEC = NOW_MS / 1000;

function validExec(overrides: Record<string, unknown> = {}) {
  return {
    version: 2,
    generated_at: NOW_SEC - 10,
    day_local: "2026-12-09",
    status: "ok",
    overall: "ok",
    stale: false,
    fast_lane_at: NOW_SEC - 15,
    slow_lane_at: NOW_SEC - 60,
    biz_lane_at: NOW_SEC - 60,
    lanes: {
      fast: { updated_at: NOW_SEC - 15, ttl_seconds: 180, stale: false, status: "ok", error: null },
      slow: { updated_at: NOW_SEC - 60, ttl_seconds: 2700, stale: false, status: "ok", error: null },
    },
    exceptions: [],
    ops_health: {
      ...UNKNOWN_EXECUTIVE_STATE.ops_health,
      status: "ok",
      health_watch: { ...UNKNOWN_EXECUTIVE_STATE.ops_health.health_watch, status: "ok", ok_count: 10, total_count: 10, stale: false, broken_reason: null },
      status_alerts: { ...UNKNOWN_EXECUTIVE_STATE.ops_health.status_alerts, status: "ok", jobs_running: 1, jobs_stalled: 0, stale: false, broken_reason: null },
      resources: {
        status: "ok",
        disk_root_pct: 55.0,
        disk_root_free_gb: 120.0,
        ram_used_pct: 60.0,
        ram_avail_gb: 6.4,
        swap_used_pct: 10.0,
        swap_used_gb: 1.6,
        psi_mem_some_avg60: 0.5,
        psi_mem_full_avg60: 0.1,
        psi_cpu_some_avg60: 1.0,
        reasons: [],
      },
      messages: { status: "ok", waiting: 0, summary_stamp: "2026-12-09-1700", detail: "0 waiting" },
    },
    fleet_and_risk: {
      ...UNKNOWN_EXECUTIVE_STATE.fleet_and_risk,
      status: "ok",
      herdr_ok: true,
      agents_total: 10,
      agents_working: 3,
      agents_blocked: 0,
      agents_done: 5,
      agents_idle: 2,
      panes_total: 10,
      engine_queue: { status: "ok", phase: "complete", blocked_issues: [], detail: "complete" },
      focus_leak: { status: "ok", day: "2026-12-08", off_window_leak_min: 0, domain_leak_min: 0, blocked_attempts: 1, override_suspected: false, override_domains: [], summary: "Clean (1 blocked)" },
    },
    business_milestones: {
      status: "ok",
      projects: [
        {
          key: "alpha",
          name: "AlphaStore",
          tier: "primary",
          status: "ok",
          progress_pct: 75.0,
          progress_method: "milestone_weighted",
          milestones_done: 2,
          milestones_total: 3,
          agents_working: 2,
          waiting_for_founder: 0,
          primary_outcome: { status: "ok", label: "Orders", value: 12, unit: "", reason: null },
          top_blocker: null,
        },
      ],
      geo: {
        status: "ok",
        source_url: "http://127.0.0.1:8788/api/projects",
        totals: { projects: 2, blocked: 0, degraded: 0, passed: 2, total_p0: 0, total_p1: 0 },
        sites: [{ id: "alpha.example", domain: "https://alpha.example", status: "PASS", health_score: 92, p0_count: 0, p1_count: 0, stub_families: 0, top_issue: null, is_flagship: true, indexed_yandex: 2400, indexed_google_pct: 55.0, clicks_7d: 10 }],
        broken_reason: null,
      },
    },
    evening_digest: {
      status: "empty",
      day: "2026-12-09",
      generated_at: "2026-12-09T06:05:00Z",
      review_window_local: "18:30-19:00",
      counts: { total: 0, queued: 0, ready: 0, needs_manual_check: 0, drafts_ready: 0 },
      stale: false,
      broken_reason: null,
    },
    ...overrides,
  };
}

describe("executive-state & evening-digest readers (NIK-1021 Round 2)", () => {
  it("accepts a fresh v2 executive state and preserves nested fields", () => {
    const parsed = parseExecutiveState(validExec(), NOW_MS);
    expect(parsed.status).toBe("ok");
    expect(parsed.overall).toBe("ok");
    expect(parsed.stale).toBe(false);
    expect(parsed.fleet_and_risk.agents_working).toBe(3);
    expect(parsed.evening_digest.status).toBe("empty");
  });

  it("fails closed to UNKNOWN_EXECUTIVE_STATE on missing, corrupt, non-v2, NaN, or corrupt nested objects", async () => {
    for (const bad of [
      null,
      [],
      "x",
      {},
      { version: 1 },
      { ...validExec(), generated_at: Number.NaN },
      { ...validExec(), status: "green" },
      // Nested validation failures (Codex RED #2):
      validExec({ ops_health: {} }),
      validExec({ ops_health: { ...validExec().ops_health, resources: { ...validExec().ops_health.resources, disk_root_pct: "90%" } } }),
      validExec({ fleet_and_risk: { ...validExec().fleet_and_risk, herdr_ok: "yes" } }),
      validExec({ business_milestones: { ...validExec().business_milestones, projects: ["not-an-object"] } }),
      validExec({ exceptions: [{ id: "x", severity: "bogus", domain: "infra", label: "L", text: "T", fix_command: null }] }),
    ]) {
      expect(parseExecutiveState(bad, NOW_MS)).toEqual(UNKNOWN_EXECUTIVE_STATE);
    }
    const dir = mkdtempSync(join(tmpdir(), "ovis-exec-"));
    try {
      expect(await readExecutiveState(join(dir, "missing.json"), NOW_MS)).toEqual(UNKNOWN_EXECUTIVE_STATE);
      const corrupt = join(dir, "corrupt.json");
      writeFileSync(corrupt, "{broken");
      expect(await readExecutiveState(corrupt, NOW_MS)).toEqual(UNKNOWN_EXECUTIVE_STATE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces fixed 180s/2700s TTLs (ignoring inflated JSON ttl_seconds), masks expired lane payloads, and preserves fresh down faults", () => {
    // Inflated ttl_seconds: 999999 MUST NOT bypass fixed 180s fast TTL!
    const tamperedFast = validExec({
      fast_lane_at: NOW_SEC - 200,
      lanes: {
        fast: { updated_at: NOW_SEC - 200, ttl_seconds: 999999, stale: false, status: "ok", error: null },
        slow: { updated_at: NOW_SEC - 60, ttl_seconds: 2700, stale: false, status: "ok", error: null },
      },
      exceptions: [
        { id: "fast-1", severity: "warn", domain: "infra", label: "VPS", text: "old fast warn", fix_command: null },
        { id: "slow-1", severity: "warn", domain: "geo", label: "GEO", text: "fresh slow warn", fix_command: null },
      ],
    });
    const staleFast = parseExecutiveState(tamperedFast, NOW_MS);
    expect(staleFast.stale).toBe(true);
    expect(staleFast.lanes.fast.stale).toBe(true);
    expect(staleFast.lanes.fast.ttl_seconds).toBe(180);
    expect(staleFast.status).toBe("unknown");
    // Fast payloads masked to null/unknown, while fresh slow payloads (projects, focus_leak, slow exceptions) stay intact!
    expect(staleFast.ops_health).toEqual(UNKNOWN_EXECUTIVE_STATE.ops_health);
    expect(staleFast.fleet_and_risk.agents_working).toBeNull();
    expect(staleFast.fleet_and_risk.focus_leak.status).toBe("ok");
    expect(staleFast.business_milestones.projects[0]?.progress_pct).toBe(75.0);
    expect(staleFast.business_milestones.projects[0]?.agents_working).toBeNull();
    expect(staleFast.evening_digest).toEqual(UNKNOWN_EVENING_SUMMARY);
    expect(staleFast.exceptions.map((e) => e.id)).toEqual(["slow-1"]);

    // Stale slow lane masks projects, GEO, and focus_leak to unknown/null
    const staleSlow = parseExecutiveState(validExec({ slow_lane_at: NOW_SEC - 3000, biz_lane_at: NOW_SEC - 3000 }), NOW_MS);
    expect(staleSlow.stale).toBe(true);
    expect(staleSlow.lanes.slow.stale).toBe(true);
    expect(staleSlow.status).toBe("unknown");
    expect(staleSlow.business_milestones).toEqual(UNKNOWN_EXECUTIVE_STATE.business_milestones);
    expect(staleSlow.fleet_and_risk.focus_leak).toEqual(UNKNOWN_EXECUTIVE_STATE.fleet_and_risk.focus_leak);
    expect(staleSlow.fleet_and_risk.agents_working).toBe(3);

    // Future-skewed generated_at expires both lanes
    const futureGen = parseExecutiveState(validExec({ generated_at: NOW_SEC + 120 }), NOW_MS);
    expect(futureGen.stale).toBe(true);
    expect(futureGen.lanes.fast.stale).toBe(true);
    expect(futureGen.lanes.slow.stale).toBe(true);
    expect(futureGen.status).toBe("unknown");

    // Fresh slow-lane `down` fault still outranks stale fast-lane `unknown` (`down > unknown`)
    const downSlowStaleFast = parseExecutiveState(
      validExec({
        fast_lane_at: NOW_SEC - 200,
        lanes: {
          fast: { updated_at: NOW_SEC - 200, ttl_seconds: 180, stale: false, status: "ok", error: null },
          slow: { updated_at: NOW_SEC - 60, ttl_seconds: 2700, stale: false, status: "down", error: null },
        },
      }),
      NOW_MS,
    );
    expect(downSlowStaleFast.status).toBe("down");
    expect(downSlowStaleFast.overall).toBe("down");
    expect(downSlowStaleFast.stale).toBe(true);
  });

  it("honors EXECUTIVE_STATE_HOME and SCREENWATCH_HOME env vars and rejects corrupt/mismatched evening digests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-env-"));
    const prevExec = process.env["EXECUTIVE_STATE_HOME"];
    const prevSw = process.env["SCREENWATCH_HOME"];
    try {
      process.env["EXECUTIVE_STATE_HOME"] = dir;
      writeFileSync(join(dir, "executive-state.json"), JSON.stringify(validExec()));
      const fromEnv = await readExecutiveState(undefined, NOW_MS);
      expect(fromEnv.status).toBe("ok");

      const valid = {
        version: 1,
        day: "2026-12-09",
        generated_at: "2026-12-09T17:50:00Z",
        review_window_local: "18:30-19:00",
        status: "ready",
        counts: { total: 1, queued: 0, ready: 1, needs_manual_check: 0, drafts_ready: 1 },
        items: [
          {
            id: 1,
            entity_key: "coworking-palhoca",
            track: "coworking",
            title: "Coworking shortlist",
            status: "ready",
            decision_summary: "Pick Impact Hub: quiet phone booths.",
            options: [{ name: "Impact Hub", price: "R$850/mo", summary: "3 booths", risk: "parking" }],
            next_action: { kind: "send_draft", text: "Message reception on WhatsApp" },
            draft: { channel: "whatsapp", recipient: "Impact Hub", body: "Olá! Vocês têm sala amanhã?", auto_send: false },
            evaluator_passed: true,
          },
        ],
      };

      // Corrupt item inside items[], mismatched counts, string "false" evaluator_passed, or contradictory counts MUST fail closed
      expect(parseEveningDigest({ ...valid, items: ["corrupt-item"] }, NOW_MS).status).toBe("unknown");
      expect(parseEveningDigest({ ...valid, counts: { ...valid.counts, total: 2 } }, NOW_MS).status).toBe("unknown");
      expect(parseEveningDigest({ ...valid, status: "empty", counts: { total: 0, queued: 9, ready: 10, needs_manual_check: 0, drafts_ready: 12 }, items: [] }, NOW_MS).status).toBe("unknown");
      expect(parseEveningDigest({ ...valid, items: [{ ...valid.items[0]!, evaluator_passed: "false" }] }, NOW_MS).status).toBe("unknown");
      expect(parseEveningDigest({ ...valid, items: [{ ...valid.items[0]!, evaluator_passed: false }] }, NOW_MS).status).toBe("unknown");
      expect(parseEveningDigest({ ...valid, day: "2026-12-07" }, NOW_MS).status).toBe("unknown");
      expect(parseEveningDigest({ ...valid, generated_at: "2026-12-07T00:00:00Z" }, NOW_MS).status).toBe("unknown");

      // Timestamp alias conflict (fresh fast_lane_at with 10,000s-old lanes.fast.updated_at) MUST expire fast lane
      const aliasBypass = parseExecutiveState(
        validExec({
          fast_lane_at: NOW_SEC - 5,
          lanes: {
            fast: { updated_at: NOW_SEC - 10_000, ttl_seconds: 180, stale: false, status: "ok", error: null },
            slow: { updated_at: NOW_SEC - 30, ttl_seconds: 2700, stale: false, status: "ok", error: null },
          },
        }),
        NOW_MS,
      );
      expect(aliasBypass.lanes.fast.stale).toBe(true);
      expect(aliasBypass.status).toBe("unknown");

      // Explicit child fault (resources.status = "down") propagates to overall "down" and unknown progress_method nulls progress_pct
      const childDown = parseExecutiveState(
        validExec({
          ops_health: {
            ...validExec().ops_health,
            status: "ok",
            resources: { ...validExec().ops_health.resources, status: "down" },
          },
          business_milestones: {
            ...validExec().business_milestones,
            projects: [
              {
                ...validExec().business_milestones.projects[0]!,
                progress_method: "unknown",
                progress_pct: 0,
              },
            ],
          },
        }),
        NOW_MS,
      );
      expect(childDown.ops_health.status).toBe("down");
      expect(childDown.status).toBe("down");
      expect(childDown.business_milestones.projects[0]?.progress_pct).toBeNull();

      // Valid digest via SCREENWATCH_HOME
      const evDir = join(dir, "evening");
      rmSync(evDir, { recursive: true, force: true });
      const { mkdirSync } = await import("node:fs");
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "2026-12-09.json"), JSON.stringify(valid));
      process.env["SCREENWATCH_HOME"] = dir;
      const ok = await readEveningDigest(undefined, NOW_MS);
      expect(ok.status).toBe("ready");
      expect(ok.counts.drafts_ready).toBe(1);
    } finally {
      if (prevExec === undefined) delete process.env["EXECUTIVE_STATE_HOME"];
      else process.env["EXECUTIVE_STATE_HOME"] = prevExec;
      if (prevSw === undefined) delete process.env["SCREENWATCH_HOME"];
      else process.env["SCREENWATCH_HOME"] = prevSw;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates executiveState and eveningDigest failures inside ProjectBoardService", async () => {
    const answer = {
      active: { nodes: [{ identifier: "NIK-1021", title: "Ovis control plane", description: "", state: { name: "Doing" }, labels: { nodes: [] }, project: { name: "Ovis" }, team: { key: "NIK" } }] },
      done: { nodes: [] },
      next: { nodes: [] },
    };
    const svc = new ProjectBoardService(
      async () => answer,
      () => NOW_MS,
      async () => ({ status: "unknown", generated_at: null, jobs: null }),
      async () => UNKNOWN_STATUS,
      async () => UNKNOWN_DAILY_VIEW,
      async () => { throw new Error("exec boom"); },
      async () => { throw new Error("evening boom"); },
    );
    const board = await svc.get();
    expect(board.stale).toBe(false);
    expect(board.projects?.[0]?.tasks[0]?.key).toBe("NIK-1021");
    expect(board.executiveState).toEqual(UNKNOWN_EXECUTIVE_STATE);
    expect(board.eveningDigest).toEqual(UNKNOWN_EVENING_DIGEST);
  });
});
