const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("cataBrowserBridge", {
  call: (request) => ipcRenderer.invoke("cata-browser-repl:call", request),
  output: (value) => ipcRenderer.send("cata-browser-repl:output", value),
});
