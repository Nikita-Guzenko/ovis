import { useSettings } from "../lib/settings.ts";
import { useGoalProgress } from "../lib/useGoalProgress.ts";
import { useT } from "../lib/i18n.ts";
import { SettingsGroup, SettingsRow, Toggle } from "./SettingsControls.tsx";

export function ProgressControls() {
  const t = useT();
  const { settings, update } = useSettings();
  const data = useGoalProgress(settings.showGoalProgress);
  return <SettingsGroup>
    <SettingsRow label={t("Task progress")} description={t("Show completed steps in the active agent plan")}>
      <Toggle label={t("Task progress")} checked={settings.showAgentProgress} onChange={(showAgentProgress) => update({ showAgentProgress })} />
    </SettingsRow>
    <SettingsRow label={t("Goal progress")} description={t("Show recorded project-goal completion")}>
      <Toggle label={t("Goal progress")} checked={settings.showGoalProgress} onChange={(showGoalProgress) => update({ showGoalProgress })} />
    </SettingsRow>
    <SettingsRow label={t("Project goal")} htmlFor="settings-goal-project">
      <select id="settings-goal-project" className="select settings-select" disabled={!settings.showGoalProgress}
        value={settings.goalProjectId} onChange={(event) => update({ goalProjectId: event.target.value })}>
        <option value="auto">{t("Automatic project")}</option>
        <option value="all">{t("All active projects")}</option>
        {settings.goalProjectId !== "auto" && settings.goalProjectId !== "all" && !data.projects?.some((project) => project.id === settings.goalProjectId)
          && <option value={settings.goalProjectId}>{t("Progress unavailable")}</option>}
        {data.projects?.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
    </SettingsRow>
  </SettingsGroup>;
}
