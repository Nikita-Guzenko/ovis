import { useEffect, useState } from "react";
import type { ProjectBoardData } from "../../shared/project-board.ts";
import { fetchProjectBoard } from "./api.ts";

/** 30 s here plus the server's 25 s cache: an issue moved to Done shows within 60 s (NIK-707 DoD). */
const POLL_MS = 30_000;

/**
 * The project drawer's board, polled while the page is visible and once more when it comes back.
 * A failed read keeps the last board, marked stale; `projects` stays null where the server has no
 * Linear (the demo, a PC without linear-axi), and the drawer's button is then not shown.
 */
export function useProjectBoard(): ProjectBoardData {
  const [data, setData] = useState<ProjectBoardData>({ projects: null, checkedAt: null, stale: false });
  useEffect(() => {
    let active = true;
    let busy = false;
    const refresh = () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      fetchProjectBoard()
        .then((next) => { if (active) setData((before) => next.projects === null && before.projects !== null ? { ...before, stale: true } : next); })
        .catch(() => { if (active) setData((before) => ({ ...before, stale: true })); })
        .finally(() => { busy = false; });
    };
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, []);
  return data;
}
