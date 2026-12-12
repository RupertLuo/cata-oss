// Boundary: neutral thread-launch prompt formatting.

export function composeLauncherPrompt({
  launcherTitle,
  requiredSkillId,
  selectedValueLines,
  userTask,
}: {
  launcherTitle: string;
  requiredSkillId: string;
  selectedValueLines: string[];
  userTask: string;
}): string {
  const sections = [
    `启动信息（由 Workbench 提供）：\n启动入口：${launcherTitle}\n已选择 Skill：${requiredSkillId}`,
  ];
  if (selectedValueLines.length > 0) {
    sections.push(`表单选择：\n${selectedValueLines.map((line) => `- ${line}`).join("\n")}`);
  }
  const task = userTask.trim();
  if (task) sections.push(`用户原文：\n${task}`);
  return sections.join("\n\n");
}
