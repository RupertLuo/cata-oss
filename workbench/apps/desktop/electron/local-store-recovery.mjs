const DOMAIN_LABELS = Object.freeze({
  automations: "自动化",
  meeting: "会议",
  settings: "设置",
  todos: "待办",
  transferStation: "中转站",
});

export async function confirmLocalStoreRecovery({
  dialog,
  parentWindow,
  shell,
  describe,
  domain,
}) {
  const label = DOMAIN_LABELS[domain];
  if (!label || typeof describe !== "function") {
    throw new Error("Local store recovery request is invalid.");
  }
  const description = await describe(domain);
  if (description.artifacts.length === 0) {
    const options = {
      type: "error",
      title: `${label}数据无法自动恢复`,
      message: "未找到可安全隔离的原数据",
      detail: [
        "Cata 没有修改任何数据。请保留现场并让研发结合以下证据排查：",
        description.diagnosticsRoot,
        description.coreLog,
      ].join("\n"),
      buttons: ["关闭"],
      defaultId: 0,
      noLink: true,
    };
    if (parentWindow && !parentWindow.isDestroyed()) {
      await dialog.showMessageBox(parentWindow, options);
    } else {
      await dialog.showMessageBox(options);
    }
    return {
      status: "failed",
      code: "no_recoverable_artifacts",
      message: "未找到可安全隔离的原数据。",
      description,
    };
  }
  const detail = [
    `此操作尝试恢复${label}功能，并使用空白数据启动。`,
    "旧内容会完整保留，但不会因此自动找回；其他模块的数据不会被清理。",
    "需要找回旧内容时，请使用设置中的本机 AI 排查或联系技术支持，无需自行编辑数据库。",
    "",
    "原数据位置：",
    ...description.artifacts,
    "",
    "隔离后保存到：",
    description.quarantineRoot,
    "",
    `只会重建${label}模块，不会清理其他模块。`,
  ].join("\n");
  while (true) {
    const options = {
      type: "warning",
      title: `${label}数据恢复`,
      message: `${label}数据无法读取`,
      detail,
      buttons: ["取消", "查看原数据", `重建${label}模块`],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
    };
    const result = parentWindow && !parentWindow.isDestroyed()
      ? await dialog.showMessageBox(parentWindow, options)
      : await dialog.showMessageBox(options);
    if (result.response === 0) return { status: "cancelled", description };
    if (result.response === 1) {
      shell.showItemInFolder(description.artifacts[0]);
      continue;
    }
    const confirmation = {
      type: "warning",
      title: `确认重建${label}模块`,
      message: `确认隔离原${label}数据并重建空白模块？`,
      detail: `${detail}\n\n此操作不会永久删除原数据，但 Cata 不会自动恢复隔离内容。`,
      buttons: ["返回", "确认隔离并重建"],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
    };
    const confirmed = parentWindow && !parentWindow.isDestroyed()
      ? await dialog.showMessageBox(parentWindow, confirmation)
      : await dialog.showMessageBox(confirmation);
    if (confirmed.response === 1) return { status: "confirmed", description };
  }
}
