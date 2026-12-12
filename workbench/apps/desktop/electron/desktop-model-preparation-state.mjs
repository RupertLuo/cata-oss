export function createDesktopModelPreparationState({
  initialState = "idle",
  publish = () => {},
} = {}) {
  let current =
    initialState === "ready" ? { state: "ready" } : { state: "idle" };
  const set = (value) => {
    current = value;
    publish(value);
  };

  return {
    current: () => current,
    begin: () =>
      set({ state: "downloading", completedBytes: 0, totalBytes: null }),
    progress(event) {
      if (event.type === "plan") {
        set({
          state: "downloading",
          completedBytes: 0,
          totalBytes: event.totalBytes,
        });
      } else if (
        event.type === "downloadProgress" &&
        event.component === "funasr"
      ) {
        set({
          state: "downloading",
          completedBytes: event.completedBytes,
          totalBytes: event.totalBytes,
        });
      }
    },
    ready: () => set({ state: "ready" }),
    failed: () => set({ state: "failed", retryable: true }),
    reset: () => set({ state: "idle" }),
  };
}
