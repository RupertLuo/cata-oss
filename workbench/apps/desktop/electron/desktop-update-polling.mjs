import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const DESKTOP_UPDATE_POLL_INTERVAL_MS = 4 * 60 * 60 * 1_000;

export function startDesktopUpdatePolling({
  check,
  intervalMs = DESKTOP_UPDATE_POLL_INTERVAL_MS,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const run = () => {
    void Promise.resolve()
      .then(() => check())
      .catch((error) => {
        // error-policy: best-effort background update checks cannot affect the running desktop session
        recordElectronBestEffortFailure("desktop-update.poll", error);
      });
  };
  run();
  const timer = setIntervalImpl(run, intervalMs);
  timer.unref?.();
  return () => clearIntervalImpl(timer);
}
