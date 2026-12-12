// Boundary: Electron-owned proof that the current Renderer finished Local Backend snapshot,
// active-thread hydration, and event replay for the current service/navigation generation.

export function createRendererBusinessReadiness({
  currentBootstrap,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let navigationGeneration = 0;
  let currentNavigationId = null;
  let waiter = null;

  function navigationStarted(navigationId) {
    navigationGeneration += 1;
    currentNavigationId = validNavigationId(navigationId) ? navigationId : null;
    return currentNavigationId !== null;
  }

  function waitForNext(serviceInstanceId, timeoutMs = 30_000) {
    reject(new Error("Renderer business-ready waiter was replaced."));
    const expectedNavigation = navigationGeneration + 1;
    return new Promise((resolve, rejectPromise) => {
      const timer = setTimer(() => {
        if (waiter?.timer === timer) waiter = null;
        rejectPromise(new Error("Renderer business recovery timed out."));
      }, timeoutMs);
      waiter = {
        expectedNavigation,
        reject: rejectPromise,
        resolve,
        serviceInstanceId,
        timer,
      };
    });
  }

  function accept(proof) {
    const bootstrap = currentBootstrap?.();
    if (proof?.serviceInstanceId !== bootstrap?.serviceInstanceId
      || proof?.navigationId !== currentNavigationId
      || currentNavigationId === null
      || !Number.isSafeInteger(proof?.latest)
      || proof.latest < 0) return false;
    if (waiter
      && waiter.expectedNavigation === navigationGeneration
      && waiter.serviceInstanceId === proof.serviceInstanceId) {
      clearTimer(waiter.timer);
      const settled = waiter;
      waiter = null;
      settled.resolve(proof);
    }
    return true;
  }

  function reject(error) {
    if (!waiter) return;
    clearTimer(waiter.timer);
    const settled = waiter;
    waiter = null;
    settled.reject(error);
  }

  return { accept, navigationStarted, reject, waitForNext };
}

function validNavigationId(value) {
  return typeof value === "string"
    && value.length >= 16
    && value.length <= 128
    && /^[A-Za-z0-9._-]+$/u.test(value);
}
