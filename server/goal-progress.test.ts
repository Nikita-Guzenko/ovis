import { expect, test } from "bun:test";
import { GoalProgressService } from "./goal-progress.ts";

const answer = (progress = 0.4) => ({ projects: { nodes: [
  { id: "goal", name: "Test: ship", progress, state: "started" },
  { id: "old", name: "Old goal", progress: 1, state: "completed" },
], pageInfo: { hasNextPage: false } } });

test("deduplicates reads and caches only active goals", async () => {
  let calls = 0;
  let clock = 1000;
  const source = new GoalProgressService(async () => { calls++; return answer(); }, () => clock);
  const [first, second] = await Promise.all([source.get(), source.get()]);
  expect(first).toEqual(second);
  expect(first.projects).toEqual([{ id: "goal", name: "Test: ship", progress: 0.4 }]);
  await source.get();
  expect(calls).toBe(1);
  clock += 60_001;
  await source.get();
  expect(calls).toBe(2);
});

test("retains last good values as stale after a failure", async () => {
  let clock = 1000;
  let fail = false;
  const source = new GoalProgressService(async () => { if (fail) throw new Error("Unavailable"); return answer(); }, () => clock);
  const good = await source.get();
  fail = true;
  clock += 60_001;
  const stale = await source.get();
  expect(stale.projects).toEqual(good.projects);
  expect(stale.checkedAt).toBe(good.checkedAt);
  expect(stale.stale).toBe(true);
});

test("does not fabricate progress from missing or incomplete data", async () => {
  for (const value of [null, {}, answer(2), { projects: { nodes: [], pageInfo: { hasNextPage: true } } }]) {
    const source = new GoalProgressService(async () => value);
    expect((await source.get()).projects).toBeNull();
    expect((await source.get()).stale).toBe(true);
  }
});
