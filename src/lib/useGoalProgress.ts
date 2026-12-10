import { useEffect, useState } from "react";
import type { GoalProgressData } from "../../shared/goal-progress.ts";
import { fetchGoalProgress } from "./api.ts";

let cached: GoalProgressData = { projects: null, checkedAt: null, stale: false };
let expires = 0;
let pending: Promise<GoalProgressData> | null = null;

async function read(): Promise<GoalProgressData> {
  if (Date.now() < expires) return cached;
  if (pending) return pending;
  pending = fetchGoalProgress().then((data) => {
    cached = data;
    expires = Date.now() + 55_000;
    return cached;
  }).catch(() => {
    cached = { ...cached, stale: true };
    expires = Date.now() + 55_000;
    return cached;
  }).finally(() => { pending = null; });
  return pending;
}

export function useGoalProgress(enabled: boolean): GoalProgressData {
  const [data, setData] = useState(cached);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const refresh = () => { void read().then((next) => { if (active) setData(next); }); };
    refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => { active = false; clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [enabled]);
  return data;
}
