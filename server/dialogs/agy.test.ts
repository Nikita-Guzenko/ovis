import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingAgyAskQuestion } from "../agy.ts";
import { answerKeys, parseInteractivePrompt } from "../prompt.ts";

describe("AGY ask_question dialog reader", () => {
  const step1Screen = [
    "to private demo/ovis-fork (main + nik-445-progress-toggle). Refresh Ovis once if cached.",
    "All 17 managed tabs are now done/idle (0 blocked, 0 working). orch-watch re-armed and standing by.",
    "> Please always start decisions and approvals with clickable questions with clickable answers, okay?",
    "7.6k in | 1.2k out | 503 thinking",
    "• Edit(~/.agents/skills/master-orchestrator/SKILL.md) (ctrl+o to expand)",
    "? [Tab Hygiene] Close 3 finished/superseded tabs (`poc-481-brand-hubs` deleted worktree, `[OLD 435k] poc-482-index-models`",
    "────────────────────────────────────────────────────────────────────────",
    "Question 1/2: [Tab Hygiene] Close 3 finished/superseded tabs (`poc-481-brand-hubs` deleted worktree,",
    "`[OLD 435k] poc-482-index-models` rolled over, `tiktok-agency-archive`)?",
    "",
    "› 1. (Recommended) Close all 3 finished/archive tabs now",
    "  2. Keep them open for now",
    "  3. Close only the 2 stale ProjectAlpha tabs",
    "  4. Write-in",
    "",
    "↑/↓ Navigate · Enter Submit · Esc Dismiss",
  ].join("\n");

  const step2Screen = [
    "Question 2/2: [Private Git Sync] Push unpushed commits (`firstmate-invoicesnap` +4, `screenwatch` +4)?",
    "",
    "› 1. (Recommended) Push the 2 unpushed own-repos + nudge active tabs",
    "     to commit/push clean work privately",
    "  2. Push only the 2 already-committed own-repos",
    "  3. Skip Git sync sweep for now",
    "  4. Write-in",
    "",
    "↑/↓ Navigate · Enter Submit · Esc Dismiss",
  ].join("\n");

  test("extracts real options, hides noisy chat dump, and never mistakes key legends for options", () => {
    const prompt = parseInteractivePrompt("agy", step1Screen);
    expect(prompt).not.toBeNull();
    expect(prompt!.fallback).toBeUndefined();
    expect(prompt!.kind).toBe("question");
    expect(prompt!.title).toBe("Question 1 of 2");
    expect(prompt!.body).toBeNull();
    expect(prompt!.question).toBe(
      "[Tab Hygiene] Close 3 finished/superseded tabs (`poc-481-brand-hubs` deleted worktree, `[OLD 435k] poc-482-index-models` rolled over, `tiktok-agency-archive`)?",
    );
    expect(prompt!.options.map((o) => o.label)).toEqual([
      "(Recommended) Close all 3 finished/archive tabs now",
      "Keep them open for now",
      "Close only the 2 stale ProjectAlpha tabs",
      "Write-in",
    ]);
    expect(prompt!.custom_option_index).toBe(3);
    expect(prompt!.multi_select).toBe(false);
    expect(prompt!.steps).toEqual([
      { label: "Question 1", answered: false, current: true },
      { label: "Question 2", answered: false, current: false },
    ]);

    expect(answerKeys(prompt!, { option_index: 0 })).toEqual([{ text: "1" }]);
    expect(answerKeys(prompt!, { option_index: 2 })).toEqual([{ text: "3" }]);
    expect(answerKeys(prompt!, { custom_text: "Close only poc-481" })).toEqual([
      { text: "4" },
      { text: "Close only poc-481" },
      { keys: ["enter"] },
    ]);
  });

  test("handles multi-question 2/2 transition and wrapped options cleanly", () => {
    const p1 = parseInteractivePrompt("agy", step1Screen)!;
    const p2 = parseInteractivePrompt("agy", step2Screen)!;
    expect(p2.id).not.toBe(p1.id);
    expect(p2.title).toBe("Question 2 of 2");
    expect(p2.body).toBeNull();
    expect(p2.steps).toEqual([
      { label: "Question 1", answered: true, current: false },
      { label: "Question 2", answered: false, current: true },
    ]);
    expect(p2.options[0]!.label).toBe("(Recommended) Push the 2 unpushed own-repos + nudge active tabs to commit/push clean work privately");
  });

  test("supports multi-select checkboxes and toggles only changed options before Enter", () => {
    const multiScreen = [
      "Select which environments to deploy:",
      "",
      "› 1. [ ] Staging",
      "  2. [x] Production",
      "  3. [ ] Canary",
      "  4. [ ] Write-in",
      "",
      "Space Toggle · ↑/↓ Navigate · Enter Submit · Esc Dismiss",
    ].join("\n");

    const prompt = parseInteractivePrompt("agy", multiScreen);
    expect(prompt).not.toBeNull();
    expect(prompt!.multi_select).toBe(true);
    expect(prompt!.body).toBeNull();
    expect(prompt!.default_option_indices).toEqual([1]);
    expect(prompt!.options.map((o) => o.label)).toEqual(["Staging", "Production", "Canary", "Write-in"]);

    expect(answerKeys(prompt!, { option_indices: [0, 1] })).toEqual([{ text: "1" }, { keys: ["enter"] }]);
    expect(answerKeys(prompt!, { option_indices: [0] })).toEqual([{ text: "1" }, { text: "2" }, { keys: ["enter"] }]);
  });

  test("submits directly when Write-in input is already active", () => {
    const writeInActive = [
      "Which branch should we target?",
      "",
      "  1. main",
      "  2. develop",
      "› 3. Write-in",
      "  Your answer: feature/",
      "",
      "Enter Confirm · Esc Dismiss",
    ].join("\n");

    const prompt = parseInteractivePrompt("agy", writeInActive);
    expect(prompt).not.toBeNull();
    expect(prompt!.custom_option_index).toBe(2);
    expect(answerKeys(prompt!, { custom_text: "feature/agy-fix" })).toEqual([
      { text: "feature/agy-fix" },
      { keys: ["enter"] },
    ]);
  });

  test("reads structured ask_question from AGY transcript tail and enriches wrapped TUI", () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-agy-ask-"));
    try {
      const path = join(dir, "transcript_full.jsonl");
      const questions = [
        {
          is_multi_select: false,
          options: [
            "(Recommended) Close all 3 finished/archive tabs now",
            "Keep them open for now",
            "Close only the 2 stale ProjectAlpha tabs",
          ],
          question: "[Tab Hygiene] Close 3 finished/superseded tabs (`poc-481-brand-hubs` deleted worktree, `[OLD 435k] poc-482-index-models` rolled over, `tiktok-agency-archive`)?",
        },
        {
          is_multi_select: true,
          options: ["firstmate-invoicesnap", "screenwatch"],
          question: "[Private Git Sync] Which repos should we push?",
        },
      ];
      const planner = JSON.stringify({
        step_index: 23,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-08T23:53:43Z",
        tool_calls: [
          { name: "edit_file", args: { Path: "/tmp/SKILL.md" } },
          { name: "ask_question", args: { questions: JSON.stringify(questions) } },
        ],
      });
      const editDone = JSON.stringify({
        step_index: 24,
        type: "GENERIC",
        status: "DONE",
        content: "Made 1 replacement in /tmp/SKILL.md",
      });
      writeFileSync(path, `${planner}\n${editDone}\n`, "utf8");

      const ask = pendingAgyAskQuestion(path);
      expect(ask).not.toBeNull();
      expect(ask!.questions).toHaveLength(2);

      const prompt = parseInteractivePrompt("agy", step1Screen, null, true, [], null, false, ask);
      expect(prompt).not.toBeNull();
      expect(prompt!.body).toBeNull();
      expect(prompt!.steps).toEqual([
        { label: "Tab Hygiene", answered: false, current: true },
        { label: "Private Git Sync", answered: false, current: false },
      ]);

      // Once ask_question completes (A1: ...), pendingAgyAskQuestion returns null.
      const askDone = JSON.stringify({
        step_index: 25,
        type: "GENERIC",
        status: "DONE",
        content: "Duration: 31s\nA1: (Recommended) Close all 3 finished/archive tabs now\nA2: screenwatch",
      });
      writeFileSync(path, `${planner}\n${editDone}\n${askDone}\n`, "utf8");
      expect(pendingAgyAskQuestion(path)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses ASCII '>' selected option 1 in AGY 1.5.27 and falls back to transcript_full.jsonl on truncated tool_calls", () => {
    const screen1527 = [
      "? Q1 [NIK-1002]: Where should each employee's DeepSeek Harness (dsh) run?",
      "? Q2 [NIK-1002]: How should DeepSeek Harness fit with oko-open-webui?",
      "",
      "Question",
      "────────────────────────────────────────────────────────────────────",
      "",
      "Question 1/2: Q1 [NIK-1002]: Where should each employee's DeepSeek Harness (dsh) run?",
      "",
      "> 1. (Recommended) Centralized per-employee dsh on Spark #3",
      "  2. Native Windows dsh installed on every PC",
      "  3. Write-in...",
      "",
      "  ↑/↓ Navigate · → Next · enter Select · esc Skip",
      "esc to cancel                                   Gemini 4 Neon · xhigh",
    ].join("\n");

    const parsedScreenOnly = parseInteractivePrompt("agy", screen1527);
    expect(parsedScreenOnly).not.toBeNull();
    expect(parsedScreenOnly!.kind).toBe("question");
    expect(parsedScreenOnly!.options.map((o) => o.label)).toEqual([
      "(Recommended) Centralized per-employee dsh on Spark #3",
      "Native Windows dsh installed on every PC",
      "Write-in",
    ]);

    const dir = mkdtempSync(join(tmpdir(), "ovis-agy-full-"));
    try {
      const compactPath = join(dir, "transcript.jsonl");
      const fullPath = join(dir, "transcript_full.jsonl");
      const fullQuestions = [
        { question: "Q1 [NIK-1002]: Where should each employee's DeepSeek Harness (dsh) run?", options: ["(Recommended) Centralized per-employee dsh on Spark #3", "Native Windows dsh installed on every PC"], is_multi_select: false },
        { question: "Q2 [NIK-1002]: How should DeepSeek Harness fit with oko-open-webui?", options: ["Replace open-webui", "Keep both"], is_multi_select: false },
      ];
      const truncatedLine = JSON.stringify({
        step_index: 42,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T17:05:25Z",
        truncated_fields: ["tool_calls"],
        tool_calls: [{ name: "ask_question", args: { questions: "[{\"question\":\"Q1 truncated..." } }],
      });
      const fullLine = JSON.stringify({
        step_index: 42,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T17:05:25Z",
        tool_calls: [{ name: "ask_question", args: { questions: JSON.stringify(fullQuestions) } }],
      });
      writeFileSync(compactPath, `${truncatedLine}\n`, "utf8");
      writeFileSync(fullPath, `${fullLine}\n`, "utf8");

      const ask = pendingAgyAskQuestion(compactPath);
      expect(ask).not.toBeNull();
      expect(ask!.questions).toHaveLength(2);
      const parsedWithFull = parseInteractivePrompt("agy", screen1527, null, true, [], null, false, ask);
      expect(parsedWithFull).not.toBeNull();
      expect(parsedWithFull!.steps?.map((s) => s.label)).toEqual([
        "Q1 [NIK-1002]: Where should…",
        "Q2 [NIK-1002]: How should D…",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores ordinary numbered lists in AGY chat output", () => {
    const normalChat = [
      "Here are the 2 steps:",
      "1. Check the logs",
      "2. Restart the service",
    ].join("\n");
    expect(parseInteractivePrompt("agy", normalChat)).toBeNull();
  });

  test("never triggers phantom Question card on assistant numbered list while Running command... is active (screenshot 1)", () => {
    const runningScreen = [
      "Dispatched to ovis-dsh-orchestrator (wAX:p3) (single-agent, zero /swarm, zero Codex):",
      "",
      "1. Smooth dsh-style typing reveal for live incoming assistant chunks (requestAnimationFrame adaptive catch-up buffer, instant snap on turn end / prefers-reduced-motion, never re-animates history).",
      "2. Exact MIT dsh live thinking shimmer + 48px right-edge fade mask on active thinking/working rows (ReasoningRow parity).",
      "",
      "Watching live (task-141) — I'll merge, rebuild, and restart live Ovis (:7317) the second it lands (~5–10 min)!",
      "────────────────────────────────────────────────────────────────────────",
      "> And can I have sidebar menu as well look exactly the same as in deep sea corners?",
      "2.4k in | 514 out | 236 thinking",
      "● Bash(ovis-ctl send wAX:p3 \"ADDITION FROM USER TO THE SAME POLISH PASS...\") (ctrl+o to expand)",
      "⣿ Running command...",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "esc to cancel                                   Gemini 4 Neon · xhigh",
    ].join("\n");

    expect(parseInteractivePrompt("agy", runningScreen)).toBeNull();
    expect(parseInteractivePrompt("agy", runningScreen, null, true, [], null, true)).toBeNull();
  });

  test("never stays stuck as phantom Question card 2 turns later across user messages, tool calls, and Loading... (screenshot 2)", () => {
    const twoTurnsLaterScreen = [
      "Dispatched to ovis-dsh-orchestrator (wAX:p3) (single-agent, zero /swarm, zero Codex):",
      "",
      "1. Smooth dsh-style typing reveal for live incoming assistant chunks (requestAnimationFrame adaptive catch-up buffer, instant snap on turn end / prefers-reduced-motion, never re-animates history).",
      "2. Exact MIT dsh live thinking shimmer + 48px right-edge fade mask on active thinking/working rows (ReasoningRow parity).",
      "",
      "Watching live (task-141) — I'll merge, rebuild, and restart live Ovis (:7317) the second it lands (~5–10 min)!",
      "> And can I have sidebar menu as well look exactly the same as in deep sea corners?",
      "2.4k in | 514 out | 236 thinking",
      "● Bash(ovis-ctl send wAX:p3 \"ADDITION FROM USER TO THE SAME POLISH PASS...\") (ctrl+o to expand)",
      "Added right into ovis-dsh-orchestrator (wAX:p3)'s current polish pass (still single-agent, zero /swarm, zero Codex):",
      "• Matching dsh web's exact sidebar menu straight from @deepseek-ai/dsh-client-ui-layout, dsh-client-ui-workspace, and dsh-client-ui-session on disk",
      "Watching live (task-141) — I'll merge, rebuild, and flip live Ovis (:7317) as soon as it commits!",
      "> @/tmp/demo-user/.ovis/paste-20261209-235615-9e26a484.png And please fix this sometimes randomly chat interface thinks that you are asking me a question",
      "⣿ Loading...",
      ">",
      "esc to cancel                                   Gemini 4 Neon · xhigh",
    ].join("\n");

    expect(parseInteractivePrompt("agy", twoTurnsLaterScreen)).toBeNull();
    expect(parseInteractivePrompt("agy", twoTurnsLaterScreen, null, true, [], null, true)).toBeNull();
  });

  test("never treats bare 'esc to cancel' working bar under an ordinary numbered list as an interactive modal footer", () => {
    const listAboveStatusBar = [
      "Dispatched to ovis-dsh-orchestrator (wAX:p3):",
      "",
      "1. Smooth typing reveal",
      "2. Live thinking shimmer",
      "",
      "esc to cancel                                   Gemini 4 Neon · xhigh",
    ].join("\n");
    expect(parseInteractivePrompt("agy", listAboveStatusBar)).toBeNull();
  });
});
