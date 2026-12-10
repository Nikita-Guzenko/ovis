#!/usr/bin/env bun
/**
 * Voice Agent Stress-Test & Benchmark Suite
 *
 * Executes automated text-prompt injection turns against the live Ovis server
 * (`/api/voice/simulate`), evaluating:
 * 1. Tool Selection Precision & Parameter Accuracy
 * 2. Response Brevity (<= 35 words for status/pane summaries)
 * 3. Humanly Comfortable & Grounded Communication
 * 4. Latency Metrics (TTFT < 500ms target, Total Turn < 2000ms)
 *
 * Safety: Uses POST /api/voice/simulate; never executes destructive actions against terminal panes.
 */

import assert from "node:assert/strict";

const BASE_URL = process.env["OVIS_URL"]?.trim() || "http://127.0.0.1:7317";
const SIMULATE_ROOM = "ovis-voice-benchmark";

interface BenchmarkCase {
  id: string;
  name: string;
  prompt: string;
  paneId?: string;
  expectedTool?: string;
  expectedArgSubstring?: string;
  maxWords?: number;
  mustClarify?: boolean;
}

interface SimulateResponse {
  ok: boolean;
  userText: string;
  replyText: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  toolResults: Array<{ name: string; result: unknown }>;
  skipped: boolean;
  wordCount: number;
  metrics: {
    ttftMs: number;
    totalMs: number;
  };
}

const TEST_SCENARIOS: BenchmarkCase[] = [
  {
    id: "TC-01",
    name: "Terminal Command Dispatch",
    prompt: "Lewis, send the command git status to pane w7G:pFG",
    paneId: "w7G:pFG",
    expectedTool: "sendMessageToSession",
    expectedArgSubstring: "git status",
  },
  {
    id: "TC-02",
    name: "Workspace Pane Inspection",
    prompt: "Lewis, which panes or coding agents do you see running right now?",
    expectedTool: "listPanes",
    maxWords: 50,
  },
  {
    id: "TC-03",
    name: "Relative Pane Navigation & Brief Summary",
    prompt: "Lewis, check what is happening in pane w7G:pG5 and summarize in under 30 words",
    paneId: "w7G:pG5",
    expectedTool: "getPaneContext",
    maxWords: 40,
  },
  {
    id: "TC-04",
    name: "Focused Pane Status Inquiry",
    prompt: "Lewis, what is the agent in pane w7G:pFG working on?",
    paneId: "w7G:pFG",
    expectedTool: "getPaneContext",
    maxWords: 40,
  },
  {
    id: "TC-05",
    name: "Ambiguous Query Clarification",
    prompt: "Lewis, can you analyze our",
    mustClarify: true,
    maxWords: 30,
  },
  {
    id: "TC-06",
    name: "Interactive Permission Approval",
    prompt: "Lewis, approve permission request req-101 for Claude",
    expectedTool: "processPermissionRequest",
    expectedArgSubstring: "req-101",
    maxWords: 35,
  },
];

async function runScenario(scenario: BenchmarkCase): Promise<{
  passed: boolean;
  actualTool?: string;
  replyText: string;
  wordCount: number;
  ttftMs: number;
  totalMs: number;
  failureReason?: string;
}> {
  const payload = {
    text: scenario.prompt,
    room: `${SIMULATE_ROOM}-${scenario.id.toLowerCase()}`,
    paneId: scenario.paneId,
    speakTts: false,
  };

  const start = performance.now();
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/api/voice/simulate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return {
      passed: false,
      replyText: "",
      wordCount: 0,
      ttftMs: -1,
      totalMs: Math.round(performance.now() - start),
      failureReason: `Network error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!res.ok) {
    const errorText = await res.text();
    return {
      passed: false,
      replyText: "",
      wordCount: 0,
      ttftMs: -1,
      totalMs: Math.round(performance.now() - start),
      failureReason: `HTTP ${res.status}: ${errorText}`,
    };
  }

  const data = (await res.json()) as SimulateResponse;
  const toolCalled = data.toolCalls[0]?.name;
  const wordCount = data.wordCount;
  const ttftMs = data.metrics.ttftMs;
  const totalMs = data.metrics.totalMs;

  // Validation 1: Tool Selection
  if (scenario.expectedTool && toolCalled !== scenario.expectedTool) {
    return {
      passed: false,
      actualTool: toolCalled,
      replyText: data.replyText,
      wordCount,
      ttftMs,
      totalMs,
      failureReason: `Expected tool ${scenario.expectedTool}, got ${toolCalled || "none"}`,
    };
  }

  // Validation 2: Expected Argument
  if (scenario.expectedArgSubstring && toolCalled) {
    const argsJson = JSON.stringify(data.toolCalls[0]?.arguments ?? {});
    if (!argsJson.toLowerCase().includes(scenario.expectedArgSubstring.toLowerCase())) {
      return {
        passed: false,
        actualTool: toolCalled,
        replyText: data.replyText,
        wordCount,
        ttftMs,
        totalMs,
        failureReason: `Tool arguments missing substring "${scenario.expectedArgSubstring}" (got ${argsJson})`,
      };
    }
  }

  // Validation 3: Clarification
  if (scenario.mustClarify) {
    const lower = data.replyText.toLowerCase();
    const isClarification = lower.includes("what") ||
      lower.includes("clarif") ||
      lower.includes("which") ||
      lower.includes("mean") ||
      lower.includes("cut off") ||
      lower.includes("finish") ||
      lower.includes("could you") ||
      lower.includes("repeat") ||
      data.skipped;
    if (!isClarification) {
      return {
        passed: false,
        actualTool: toolCalled,
        replyText: data.replyText,
        wordCount,
        ttftMs,
        totalMs,
        failureReason: `Expected clarification response, got "${data.replyText}"`,
      };
    }
  }

  // Validation 4: Word Count Constraint
  if (scenario.maxWords && wordCount > scenario.maxWords) {
    return {
      passed: false,
      actualTool: toolCalled,
      replyText: data.replyText,
      wordCount,
      ttftMs,
      totalMs,
      failureReason: `Word count exceeded: ${wordCount} > max ${scenario.maxWords}`,
    };
  }

  return {
    passed: true,
    actualTool: toolCalled,
    replyText: data.replyText,
    wordCount,
    ttftMs,
    totalMs,
  };
}

async function main() {
  console.log(`\n=== OVIS SOVEREIGN VOICE BENCHMARK (INKLING ON SPARKS) ===`);
  console.log(`Target Server: ${BASE_URL}\n`);

  // Verify server is ready
  const healthRes = await fetch(`${BASE_URL}/api/voice/status`).catch(() => null);
  if (!healthRes || !healthRes.ok) {
    console.error(`ERROR: Server at ${BASE_URL} is not responding to /api/voice/status`);
    process.exit(1);
  }
  const status = await healthRes.json() as { status: string; hasBrain: boolean; brainModel?: string };
  console.log(`Service Status: ${status.status} | Brain Model: ${status.brainModel || "default"} (Ready: ${status.hasBrain})\n`);

  const results: Array<{
    id: string;
    name: string;
    tool: string;
    words: number;
    ttftMs: number;
    totalMs: number;
    passed: boolean;
    reason?: string;
  }> = [];

  for (const scenario of TEST_SCENARIOS) {
    process.stdout.write(`[RUN] ${scenario.id}: ${scenario.name}... `);
    const result = await runScenario(scenario);
    if (result.passed) {
      console.log(`PASS (${result.ttftMs}ms TTFT, ${result.totalMs}ms total, ${result.wordCount} words)`);
    } else {
      console.log(`FAIL: ${result.failureReason}`);
    }
    results.push({
      id: scenario.id,
      name: scenario.name,
      tool: result.actualTool || "none",
      words: result.wordCount,
      ttftMs: result.ttftMs,
      totalMs: result.totalMs,
      passed: result.passed,
      reason: result.failureReason,
    });
  }

  // Summary Scorecard Table
  console.log(`\n============================ SCORECARD ============================`);
  console.log(`| ID    | Scenario                        | Tool Called         | Words | TTFT  | Total | Status |`);
  console.log(`|:------|:--------------------------------|:--------------------|:-----:|:-----:|:-----:|:------:|`);
  for (const r of results) {
    const id = r.id.padEnd(5);
    const name = r.name.slice(0, 31).padEnd(31);
    const tool = r.tool.slice(0, 19).padEnd(19);
    const words = String(r.words).padStart(5);
    const ttft = `${r.ttftMs}ms`.padStart(5);
    const total = `${r.totalMs}ms`.padStart(5);
    const status = r.passed ? " PASS " : " FAIL ";
    console.log(`| ${id} | ${name} | ${tool} | ${words} | ${ttft} | ${total} | ${status} |`);
  }
  console.log(`===================================================================\n`);

  const passCount = results.filter((r) => r.passed).length;
  const validTtft = results.map((r) => r.ttftMs).filter((t) => t > 0);
  const avgTtft = Math.round(validTtft.reduce((a, b) => a + b, 0) / (validTtft.length || 1));
  const avgTotal = Math.round(results.map((r) => r.totalMs).reduce((a, b) => a + b, 0) / results.length);

  console.log(`Summary: ${passCount}/${results.length} Scenarios Passed (${Math.round((passCount / results.length) * 100)}%)`);
  console.log(`Average TTFT: ${avgTtft} ms | Average Turn Time: ${avgTotal} ms\n`);

  // Clean up benchmark rooms
  for (const s of TEST_SCENARIOS) {
    await fetch(`${BASE_URL}/api/voice/disconnect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room: `${SIMULATE_ROOM}-${s.id.toLowerCase()}` }),
    }).catch(() => {});
  }

  if (passCount < results.length) {
    console.error(`Benchmark completed with ${results.length - passCount} failure(s).`);
    process.exit(1);
  }

  console.log(`ALL VOICE BENCHMARKS PASSED 100%`);
  process.exit(0);
}

main().catch((err) => {
  console.error("Fatal benchmark error:", err);
  process.exit(1);
});
