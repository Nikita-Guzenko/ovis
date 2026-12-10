import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { UNKNOWN_DAILY_VIEW, type DailyViewAction, type DailyViewData, type DailyViewLine } from "../shared/project-board.ts";

export { UNKNOWN_DAILY_VIEW };

const runDailyView = promisify(execFile);

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T => allowed.includes(value as T);
const nullableText = (value: unknown): value is string | null => value === null || typeof value === "string";

const LINE_IDS = ["system", "messages", "tip"] as const;
const LINE_STATUS = ["ok", "waiting", "down", "unknown"] as const;
const OVERALL = ["ok", "attention", "down", "unknown"] as const;
const ACTION_KIND = ["send_draft", "check_issue", "try_tip", "none"] as const;

function parseLine(value: unknown, id: DailyViewLine["id"]): DailyViewLine | undefined {
  if (!isRow(value) || value["id"] !== id || !oneOf(value["status"], LINE_STATUS)) return undefined;
  const { label, badge, text } = value;
  if (typeof label !== "string" || typeof badge !== "string" || typeof text !== "string") return undefined;
  return { id, label, status: value["status"], badge, text };
}

function parseAction(value: unknown): DailyViewAction | undefined {
  if (!isRow(value) || !oneOf(value["kind"], ACTION_KIND) || typeof value["text"] !== "string"
    || !nullableText(value["command"]) || !nullableText(value["draft_preview"])) return undefined;
  return { kind: value["kind"], text: value["text"], command: value["command"], draft_preview: value["draft_preview"] };
}

/**
 * Strict on purpose (NIK-853): a view with a wrong field, a missing line or lines out of order
 * (system, messages, tip) is unknown as a whole, never half shown and never a guessed "OK".
 */
export function parseDailyView(value: unknown): DailyViewData {
  if (!isRow(value) || typeof value["generated_at"] !== "number" || !Number.isFinite(value["generated_at"])
    || !oneOf(value["overall"], OVERALL) || !Array.isArray(value["lines"]) || value["lines"].length !== LINE_IDS.length) return UNKNOWN_DAILY_VIEW;
  const day = value["day"] === undefined ? null : value["day"];
  if (!nullableText(day)) return UNKNOWN_DAILY_VIEW;
  const lines: DailyViewLine[] = [];
  for (const [index, id] of LINE_IDS.entries()) {
    const line = parseLine(value["lines"][index], id);
    if (!line) return UNKNOWN_DAILY_VIEW;
    lines.push(line);
  }
  const action = parseAction(value["action"]);
  if (!action) return UNKNOWN_DAILY_VIEW;
  return { status: "ok", generated_at: value["generated_at"], day, overall: value["overall"], lines, action };
}

/** 6 Dec 2026: only reads `daily-view json`; Ovis never runs the view's action command (e.g. "send 1"), the user does. */
export async function readDailyView(binary = join(homedir(), ".local/bin/daily-view"), timeout = 3000, env = process.env): Promise<DailyViewData> {
  try {
    const { stdout } = await runDailyView(binary, ["json"], { timeout, maxBuffer: 1024 * 1024, env });
    return parseDailyView(JSON.parse(stdout));
  } catch {
    // Missing CLI, timeout, a non-zero exit and invalid JSON all mean unknown, independently of Linear.
    return UNKNOWN_DAILY_VIEW;
  }
}
