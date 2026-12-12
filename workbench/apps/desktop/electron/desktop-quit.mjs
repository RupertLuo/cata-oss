// Boundary: user-cancellable editor preflight before destructive quit or update work.
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export function createOrdinaryQuitCoordinator({
  getEditorHost,
  isHandoffPreparing,
  prepareQuit,
  finishQuit,
}) {
  let quitPromise = null;
  async function prepare() {
    const editorHost = getEditorHost();
    if (editorHost && !(await editorHost.closeAll())) return false;
    return prepareQuit();
  }
  return function beginOrdinaryQuit() {
    if (isHandoffPreparing()) return;
    if (!quitPromise) {
      quitPromise = prepare()
        .then((prepared) => {
          if (!prepared) {
            quitPromise = null;
            return;
          }
          finishQuit();
        })
        .catch((error) => {
          // error-policy: best-effort ordinary-quit diagnostics preserve failed cleanup for a later retry
          recordElectronBestEffortFailure("shutdown.desktop", error);
          quitPromise = null;
        });
    }
    return quitPromise;
  };
}

export async function confirmDesktopUpdateInstall(
  { getWindow, getEditorHost, dialog },
  state,
) {
  const mainWindow = getWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const labels = {
    visibleTurn: "对话任务",
    meetingCapture: "会议录音或现场转写",
    meetingJob: "会议生成任务",
    automationRun: "自动化任务",
    transferWork: "Transfer 处理",
    hostFileWriter: "文件写入",
    hostToolOperation: "Browser 或 Office 操作",
    unknown: "无法确认的后台活动",
  };
  const work = state.readiness.categories
    .map(({ category, count }) => `${labels[category] ?? "后台任务"}：${count}`)
    .join("\n");
  const result = await dialog.showMessageBox(mainWindow, {
    type: "warning",
    buttons: ["取消", "强制结束任务并重启更新"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: `更新 Cata ${state.version}`,
    message: "继续升级将强制中断所有任务，包括确认期间新启动的任务。",
    detail: work
      ? `检查时检测到以下任务：\n${work}`
      : "检查时未检测到运行中的任务；该快照不是安装冻结后的最终状态。",
  });
  if (result.response !== 1) return false;

  // Update installation eventually tears down the whole Host generation. Do
  // not let that forceful path bypass the same Save/Don't Save/Cancel decision
  // used by an ordinary quit: the user explicitly approved ending background
  // work, not discarding a document they are editing.
  const editorHost = getEditorHost();
  return !editorHost || (await editorHost.closeAll());
}
