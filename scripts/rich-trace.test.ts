import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRichTraceReport,
  formatTraceReport,
  parseVoiceLogLines,
  selectSession,
  summarizeSessions,
} from "./rich-trace.ts";

describe("rich-trace diagnostic CLI (NIK-861)", () => {
  it("merges voice-conversation.log + filtered codex logs_2.sqlite and detects anomalies", () => {
    const dir = mkdtempSync(join(tmpdir(), "rich-trace-test-"));
    const voiceLogPath = join(dir, "voice.log");
    const codexDbPath = join(dir, "logs_2.sqlite");

    try {
      writeFileSync(
        voiceLogPath,
        [
          '[2026-12-04T22:50:12.767Z] [codex-live-abc12345] SYSTEM: SESSION_START {"threadId":"01a24340-391b-78c2-9fce-b78f1be0677f","model":"gpt-6-luna","requestedEffort":"low","effectiveEffort":"high","delegationAckFiller":false,"carryoverCount":1}',
          '[2026-12-04T22:50:20.000Z] [codex-live-abc12345] TOOL:  [Tool: sendMessageToSession({"paneId":"wa","message":"ping"})]',
          '[2026-12-04T22:50:21.200Z] [codex-live-abc12345] USER: Tell wa ping',
          '[2026-12-04T22:50:21.500Z] [codex-live-abc12345] TOOL_RESULT: {"tool":"sendMessageToSession","ok":false,"error":"pane_not_found","durationMs":42}',
          '[2026-12-04T22:50:25.000Z] [codex-live-abc12345] TOOL_RESULT: {"tool":"spawnProjectSession","ok":true,"status":"started_not_ready","delivered":false,"durationMs":12005}',
          '[2026-12-04T22:50:28.000Z] [codex-live-abc12345] SYSTEM: CLIENT_EVENT {"kind":"webrtc_state","state":"failed","visibility":"hidden","online":true}',
          '[2026-12-04T22:50:29.000Z] [codex-live-abc12345] SYSTEM: SESSION_CLOSE {"threadId":"01a24340-391b-78c2-9fce-b78f1be0677f","reason":"transport closed","durationMs":16233,"turns":6}',
        ].join("\n"),
        "utf8"
      );

      const db = new Database(codexDbPath);
      db.run(`
        CREATE TABLE logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          ts_nanos INTEGER NOT NULL,
          level TEXT NOT NULL,
          target TEXT NOT NULL,
          feedback_log_body TEXT
        )
      `);
      const tBase = Math.floor(Date.parse("2026-12-04T22:50:20Z") / 1000);
      const insert = db.prepare(
        "INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body) VALUES (?1, ?2, ?3, ?4, ?5)"
      );
      // Noisy frame that MUST be filtered out
      insert.run(
        tBase,
        100_000_000,
        "TRACE",
        "codex_api::realtime_websocket::wire",
        "session.input_audio.append base64-blob"
      );
      // Contentless realtime event spam that MUST be filtered out
      insert.run(
        tBase,
        200_000_000,
        "INFO",
        "codex_core::realtime_conversation",
        "received realtime conversation event"
      );
      // Real turn effort event that MUST be kept and flagged
      insert.run(
        tBase,
        300_000_000,
        "INFO",
        "codex_core::stream_events_utils",
        'turn{thread.id=01a24340-391b-78c2-9fce-b78f1be0677f model=gpt-6-luna codex.turn.reasoning_effort=high}: run_turn'
      );
      // Real DynamicToolResult failure that MUST be kept and flagged
      insert.run(
        tBase + 1,
        500_000_000,
        "DEBUG",
        "codex_core::session::handlers",
        'Submission thread_id=01a24340-391b-78c2-9fce-b78f1be0677f op=DynamicToolResult { id: "call_1", success: false }'
      );
      // Transport closed without thread_id MUST still be kept
      insert.run(
        tBase + 9,
        0,
        "INFO",
        "codex_core::realtime_conversation",
        "realtime conversation transport closed"
      );
      db.close();

      const entries = parseVoiceLogLines(
        '[2026-12-04T22:50:12.767Z] [codex-live-abc12345] SYSTEM: SESSION_START {"threadId":"01a24340-391b-78c2-9fce-b78f1be0677f"}'
      );
      const sessions = summarizeSessions(entries);
      expect(selectSession(sessions, "last")?.threadId).toBe("01a24340-391b-78c2-9fce-b78f1be0677f");

      const report = buildRichTraceReport({
        voiceLogPath,
        codexDbPath,
        includeJournal: false,
        target: "last",
      });

      expect(report).not.toBeNull();
      expect(report!.session.sessionId).toBe("codex-live-abc12345");
      expect(report!.session.threadId).toBe("01a24340-391b-78c2-9fce-b78f1be0677f");

      // Filtered out raw audio & empty realtime event noise
      expect(report!.timeline.some((e) => e.detail.includes("base64-blob"))).toBe(false);
      expect(report!.timeline.some((e) => e.detail.includes("received realtime conversation event"))).toBe(false);
      // Included real Codex events
      expect(report!.timeline.some((e) => e.kind === "TURN_EFFORT")).toBe(true);
      expect(report!.timeline.some((e) => e.kind === "CODEX_TOOL_RESULT" && e.detail.includes("success: false"))).toBe(true);
      expect(report!.timeline.some((e) => e.kind === "CODEX_RT_CLOSE")).toBe(true);

      const codes = report!.anomalies.map((a) => a.code);
      expect(codes).toContain("effort_mismatch");
      expect(codes).toContain("tool_failed");
      expect(codes).toContain("task_not_delivered");
      expect(codes).toContain("client_webrtc_state");
      expect(codes).toContain("tool_before_user_ts");
      expect(codes).toContain("codex_high_effort");
      expect(codes).toContain("codex_tool_failure");

      const text = formatTraceReport(report!);
      expect(text).toContain("=== Rich Trace: codex-live-abc12345 ===");
      expect(text).toContain("effort_mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags unanswered user turns, truncated assistant replies, Braille chrome leaks, and BRAIN_EMPTY/SKIP_TURN_BLOCKED", () => {
    const dir = mkdtempSync(join(tmpdir(), "rich-trace-anomalies-"));
    const voiceLogPath = join(dir, "voice.log");
    try {
      writeFileSync(
        voiceLogPath,
        [
          '[2026-12-05T17:34:51.000Z] [ovis-voice-test1] PROACTIVE: Update from "codex-route": ⠈⠿⣿⣿⣿⣿⣶⣾⣿⣿⣿⣿⠟⠋⠁ › Ask Codex to do anything',
          '[2026-12-05T17:34:52.000Z] [ovis-voice-test1] USER: ask Rich to open olx.com.br',
          '[2026-12-05T17:35:20.000Z] [ovis-voice-test1] SYSTEM: BRAIN_EMPTY {"finishReason":"length","reasoningChars":900}',
          '[2026-12-05T17:35:21.000Z] [ovis-voice-test1] SYSTEM: SKIP_TURN_BLOCKED {"input":"harish what\'s up","reason":"thought harish was another person"}',
          '[2026-12-05T17:35:25.000Z] [ovis-voice-test1] ASSISTANT: It is up and idle — Codex is sitting at its prompt waiting for',
        ].join("\n"),
        "utf8"
      );

      const report = buildRichTraceReport({
        voiceLogPath,
        codexDbPath: null,
        includeJournal: false,
        target: "last",
      });

      expect(report).not.toBeNull();
      const codes = report!.anomalies.map((a) => a.code);
      expect(codes).toContain("braille_chrome_leak");
      expect(codes).toContain("unanswered_user_turn");
      expect(codes).toContain("brain_empty");
      expect(codes).toContain("skip_turn_blocked");
      expect(codes).toContain("truncated_assistant_reply");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
