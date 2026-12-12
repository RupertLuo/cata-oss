// Startup completion may arrive before bootstrap has finished binding optional services.
export function createDesktopPostReady({
  isClosing,
  startOffice,
  startUpdates,
  recordStage,
  reportFailure,
}) {
  let settleBootstrap;
  const bootstrapSettled = new Promise((resolve) => {
    settleBootstrap = resolve;
  });
  let work = null;

  return {
    settleBootstrap,
    schedule() {
      work ??= bootstrapSettled
        .then(async () => {
          if (isClosing()) return;
          recordStage();
          void startOffice();
          await startUpdates();
        })
        .catch((error) => reportFailure("desktop-update.post-ready", error));
      return work;
    },
  };
}
