// Boundary: neutral thread-launch skill resolution.

import type { CapabilityResource, SkillReference } from "../../local-backend/contracts";

export function resolveLauncherSkill(
  requiredSkillId: string | null,
  capabilities: CapabilityResource[],
): SkillReference | null {
  if (!requiredSkillId) return null;
  const capability = capabilities.find(
    (candidate) => candidate.kind === "skill" && candidate.id === requiredSkillId,
  );
  return capability ? { id: capability.id, version: capability.version } : null;
}

export function mergeLauncherSkills(
  required: SkillReference,
  selected: SkillReference[],
): SkillReference[] {
  return [required, ...selected.filter((skill) => skill.id !== required.id)];
}
