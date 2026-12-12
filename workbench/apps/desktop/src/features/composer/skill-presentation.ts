// Boundary: shared Composer skill presentation.

import skillDisplayNames from "./skill-display-names.zh-CN.json";

const SKILL_DISPLAY_NAMES: Record<string, string> = skillDisplayNames;

export function skillDisplayName(id: string): string {
  return SKILL_DISPLAY_NAMES[id] ?? id;
}
