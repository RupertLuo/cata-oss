export const RENDERER_UNRESPONSIVE_GRACE_MS = 10_000;
export const MAX_RENDERER_UNRESPONSIVE_RELOADS = 2;

export function createRendererUnresponsiveRecovery({
  reload,
  isAllowed = () => true,
  onGiveUp = () => undefined,
  onReloadFailure = () => undefined,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof reload !== "function") {
    throw new TypeError(
      "Renderer unresponsive recovery requires a reload operation.",
    );
  }
  let timer = null;
  let reloads = 0;
  let terminal = false;

  const cancelTimer = () => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  const schedule = () => {
    cancelTimer();
    timer = setTimer(() => {
      timer = null;
      if (terminal || !isAllowed()) return;
      if (reloads >= MAX_RENDERER_UNRESPONSIVE_RELOADS) {
        terminal = true;
        try {
          onGiveUp({ reloads });
        } catch {
          /* notification cannot alter terminal state */
        }
        return;
      }
      reloads += 1;
      try {
        reload();
      } catch (error) {
        try {
          onReloadFailure({ error, reloads });
        } catch {
          /* diagnostics are best effort */
        }
      }
      schedule();
    }, RENDERER_UNRESPONSIVE_GRACE_MS);
    timer?.unref?.();
  };

  return {
    dispose() {
      terminal = true;
      cancelTimer();
    },
    responsive() {
      if (terminal || timer === null) return false;
      cancelTimer();
      reloads = 0;
      return true;
    },
    unresponsive() {
      if (terminal || timer !== null || !isAllowed()) return false;
      schedule();
      return true;
    },
  };
}
