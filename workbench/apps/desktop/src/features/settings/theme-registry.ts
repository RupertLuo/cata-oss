import type { WorkbenchThemeId } from "../../platform/workbench-theme";

export interface WorkbenchThemeDefinition {
  id: WorkbenchThemeId;
  label: string;
  summary: string;
  swatches: readonly [string, string, string, string];
}

export const WORKBENCH_THEMES: readonly WorkbenchThemeDefinition[] = [
  {
    id: "catalyst",
    label: "Cata 浅色",
    summary: "浅色侧栏、近乎灰阶、文本优先的极简工作台，字重克制、动画跟手。",
    swatches: ["#f4f4f3", "#ffffff", "#ececeb", "#1a1a1a"],
  },
  {
    id: "catalyst-dark",
    label: "Cata 深色",
    summary: "石墨底、克制强调、低眩光的深色工作台。",
    swatches: ["#171717", "#1a1a1a", "#2a2a2a", "#ededed"],
  },
] as const;
