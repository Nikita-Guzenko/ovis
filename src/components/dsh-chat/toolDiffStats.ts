import { patchText } from "../../../shared/patch.ts";
import { lineDiff } from "../../lib/diff.ts";

export interface ToolDiffTotals {
  readonly added: number;
  readonly removed: number;
}

function patchDiffTotals(patch: string): ToolDiffTotals | null {
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("*** ") || line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return added === 0 && removed === 0 ? null : { added, removed };
}

function pairDiffTotals(before: string, after: string): ToolDiffTotals {
  let added = 0;
  let removed = 0;
  for (const line of lineDiff(before, after)) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
  }
  return { added, removed };
}

/**
 * Extracts compact `+added / -removed` line counts for edit and patch tool calls,
 * matching DeepSeek Harness's inline `ToolRow` diff statistics.
 */
export function toolDiffTotals(input: string, argumentsOmitted?: boolean): ToolDiffTotals | null {
  if (argumentsOmitted || input.length === 0 || input.length > 64_000) return null;
  const patch = patchText(input);
  if (patch !== null) return patchDiffTotals(patch);
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const oldStr = typeof record["old_string"] === "string" ? record["old_string"] : undefined;
  const newStr = typeof record["new_string"] === "string" ? record["new_string"] : undefined;
  if (oldStr !== undefined || newStr !== undefined) {
    const totals = pairDiffTotals(oldStr ?? "", newStr ?? "");
    return totals.added === 0 && totals.removed === 0 ? null : totals;
  }
  if (Array.isArray(record["edits"])) {
    let added = 0;
    let removed = 0;
    for (const item of record["edits"]) {
      if (item === null || typeof item !== "object") return null;
      const edit = item as Record<string, unknown>;
      const before = typeof edit["old_string"] === "string" ? edit["old_string"] : undefined;
      const after = typeof edit["new_string"] === "string" ? edit["new_string"] : undefined;
      if (before === undefined && after === undefined) continue;
      const totals = pairDiffTotals(before ?? "", after ?? "");
      added += totals.added;
      removed += totals.removed;
    }
    return added === 0 && removed === 0 ? null : { added, removed };
  }
  return null;
}
