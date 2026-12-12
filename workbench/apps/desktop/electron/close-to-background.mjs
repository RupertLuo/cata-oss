// Main owns window lifetime. Explicit quit/update teardown still closes the window normally.
export function installCloseToBackground(window, { allowClose }) {
  const close = (event) => {
    if (allowClose()) return;
    event.preventDefault();
    window.hide();
  };
  window.on("close", close);
  return () => window.off("close", close);
}
