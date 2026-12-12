// Narrow guest bridge: no filesystem, arbitrary IPC, tool execution, fetch or automatic send.
const { contextBridge, ipcRenderer } = require("electron");
let period = 0;
let count = 0;
function send(kind, value) {
  const now = Date.now();
  if (now - period >= 1000) {
    period = now;
    count = 0;
  }
  if (++count > 8) return;
  ipcRenderer.sendToHost("cata-visualization", { version: 1, kind, value });
}
contextBridge.exposeInMainWorld(
  "cataVisualization",
  Object.freeze({
    version: 1,
    resize(height) {
      if (Number.isFinite(height))
        send("resize", Math.max(240, Math.min(720, Math.round(height))));
    },
    proposeFollowup(text) {
      if (typeof text === "string" && text.trim() && text.length <= 4000)
        send("followup", text);
    },
  }),
);
ipcRenderer.on("cata-visualization:theme", (_event, theme) => {
  if (theme !== "dark" && theme !== "light") return;
  document.documentElement.dataset.cataTheme = theme;
  const tokens =
    theme === "dark"
      ? ["#1a1a1a", "#ececec", "#aaa", "#424242", "#80b7c0"]
      : ["#fff", "#262626", "#777", "#e5e5e5", "#467f89"];
  ["bg", "text", "muted", "line", "accent"].forEach((name, i) =>
    document.documentElement.style.setProperty(`--cata-${name}`, tokens[i]),
  );
  window.dispatchEvent(new Event("cata-theme-change"));
});
window.addEventListener("DOMContentLoaded", () => send("ready", null), {
  once: true,
});
