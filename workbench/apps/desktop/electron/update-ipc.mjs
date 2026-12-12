const HANDLERS = [
  ["update:status", "status"],
  ["update:check", "check"],
  ["update:download", "download"],
  ["update:request-install", "requestInstall"],
  ["update:cancel-install", "cancelInstall"],
  ["update:retry-recovery", "retryRecovery"],
  ["update:preferences", "preferences"],
];

export function registerDesktopUpdateIpc({
  ipcMain,
  coordinator,
  publishState,
  authorize,
}) {
  const coordinatorReady = Promise.resolve(coordinator);
  let disposed = false;
  let unsubscribe = () => undefined;
  for (const [channel, method] of HANDLERS) {
    ipcMain.handle(channel, async (event, ...args) => {
      authorize?.(event);
      if (args.length !== 0)
        throw new Error(`${channel} accepts no renderer input.`);
      const target = await coordinatorReady;
      return target[method]();
    });
  }
  ipcMain.handle("update:set-preferences", async (event, ...args) => {
    authorize?.(event);
    if (args.length !== 1)
      throw new Error("update:set-preferences accepts one preferences object.");
    const target = await coordinatorReady;
    return target.setPreferences(args[0]);
  });
  void coordinatorReady
    .then((target) => {
      if (disposed) return;
      unsubscribe = target.onState((state) => publishState({ ...state }));
      publishState({ ...target.status() });
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    unsubscribe();
    for (const [channel] of HANDLERS) ipcMain.removeHandler(channel);
    ipcMain.removeHandler("update:set-preferences");
  };
}
