export interface GoalProject {
  id: string;
  name: string;
  progress: number;
}

export interface GoalProgressData {
  projects: GoalProject[] | null;
  checkedAt: string | null;
  stale: boolean;
}
