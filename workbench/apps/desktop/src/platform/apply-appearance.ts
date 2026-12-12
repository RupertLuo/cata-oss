import type { AppearanceSettingsResource } from "../local-backend/contracts";
import { appearanceHostBridge, type AppearanceHostBridge } from "./appearance-host";
import { normalizeWorkbenchTheme, themeColorScheme } from "./workbench-theme";

export async function applyAppearance(
  settings: Omit<AppearanceSettingsResource, "theme"> & { theme: unknown },
  host: AppearanceHostBridge = appearanceHostBridge,
): Promise<void> {
  const theme = normalizeWorkbenchTheme(settings.theme);
  document.documentElement.dataset.theme = theme;
  document.documentElement.lang = settings.language;
  await host.setTheme(themeColorScheme(theme));
}
