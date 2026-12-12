// Boundary: Workbench theme identity, legacy normalization, and native projection.

export type WorkbenchThemeId = "catalyst" | "catalyst-dark";

export const DEFAULT_WORKBENCH_THEME_ID: WorkbenchThemeId = "catalyst";

const WORKBENCH_THEME_IDS = new Set<WorkbenchThemeId>([
  "catalyst",
  "catalyst-dark",
]);

// 旧主题(professional/warm/clear/night)与系统值统一迁移到 Cata。
export function normalizeWorkbenchTheme(value: unknown): WorkbenchThemeId {
  if (value === "catalyst-dark" || value === "dark" || value === "night") {
    return "catalyst-dark";
  }
  return typeof value === "string"
    && WORKBENCH_THEME_IDS.has(value as WorkbenchThemeId)
    ? value as WorkbenchThemeId
    : DEFAULT_WORKBENCH_THEME_ID;
}

export function themeColorScheme(value: unknown): "light" | "dark" {
  return normalizeWorkbenchTheme(value) === "catalyst-dark" ? "dark" : "light";
}
