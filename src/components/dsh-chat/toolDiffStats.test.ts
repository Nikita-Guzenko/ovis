import { describe, expect, it } from "bun:test";
import { toolDiffTotals } from "./toolDiffStats.ts";

describe("toolDiffTotals", () => {
  it("counts added and removed lines from apply_patch inputs", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n*** End Patch";
    expect(toolDiffTotals(patch)).toEqual({ added: 2, removed: 1 });
  });

  it("counts added and removed lines from old_string/new_string JSON edits", () => {
    const input = JSON.stringify({
      file_path: "src/app.ts",
      old_string: "line 1\nline 2",
      new_string: "line 1\nline 2 updated\nline 3",
    });
    expect(toolDiffTotals(input)).toEqual({ added: 2, removed: 1 });
  });

  it("aggregates multi-edit arrays and returns null for non-edit tools", () => {
    const multi = JSON.stringify({
      file_path: "src/app.ts",
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: "", new_string: "c\nd" },
      ],
    });
    expect(toolDiffTotals(multi)).toEqual({ added: 3, removed: 1 });
    expect(toolDiffTotals(JSON.stringify({ command: "bun test" }))).toBeNull();
    expect(toolDiffTotals("not json")).toBeNull();
  });
});
