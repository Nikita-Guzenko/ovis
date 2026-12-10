import { expect, test } from "bun:test";
import { goalPercent, goalSelection, planPercent } from "./goalProgress.ts";
import { sanitizeSettings } from "./settings.ts";

const goals = [
  { id: "a", name: "AlphaStore: orders", progress: 0.2 },
  { id: "b", name: "AlphaStore: catalog", progress: 0.6 },
  { id: "c", name: "BetaApp: leads", progress: 1 },
];

test("counts completed plan steps without guessing absent plans", () => {
  expect(planPercent({ done: 2, total: 5, current: null })).toBe(40);
  expect(planPercent(null)).toBeNull();
  expect(planPercent({ done: 0, total: 0, current: null })).toBeNull();
  expect(planPercent({ done: 4, total: 3, current: null })).toBeNull();
});

test("automatic goal scope follows the workspace and explicit choices stay explicit", () => {
  expect(goalPercent(goalSelection(goals, "auto", "/tmp/demo-user/alphastore.example"))).toBe(40);
  expect(goalPercent(goalSelection(goals, "c", "alpha"))).toBe(100);
  expect(goalSelection(goals, "auto", "unmapped")).toEqual(goals);
  expect(goalPercent(goalSelection(goals, "missing", "alpha"))).toBeNull();
  const short = [{ id: "a", name: "ALN: delivery", progress: 0.5 }, { id: "b", name: "Other", progress: 1 }];
  expect(goalSelection(short, "auto", "walnut")).toEqual(short);
  expect(goalSelection(short, "auto", "firstmate-aln")).toEqual([short[0]!]);
});

test("progress switches and selected goal survive sanitization", () => {
  const saved = sanitizeSettings({ showAgentProgress: false, showGoalProgress: true, goalProjectId: "all" });
  expect(sanitizeSettings(JSON.parse(JSON.stringify(saved)))).toMatchObject({ showAgentProgress: false, showGoalProgress: true, goalProjectId: "all" });
  expect(sanitizeSettings({ showAgentProgress: "yes", goalProjectId: "invalid" })).toMatchObject({ showAgentProgress: true, goalProjectId: "auto" });
});
