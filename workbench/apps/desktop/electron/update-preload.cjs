"use strict";

function createDesktopUpdatePreloadBridge(ipcRenderer) {
  return {
    status: () => ipcRenderer.invoke("update:status"),
    check: () => ipcRenderer.invoke("update:check"),
    download: () => ipcRenderer.invoke("update:download"),
    requestInstall: () => ipcRenderer.invoke("update:request-install"),
    cancelInstall: () => ipcRenderer.invoke("update:cancel-install"),
    retryRecovery: () => ipcRenderer.invoke("update:retry-recovery"),
    preferences: () => ipcRenderer.invoke("update:preferences"),
    setPreferences: (preferences) => ipcRenderer.invoke("update:set-preferences", preferences),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("update:state", listener);
      return () => ipcRenderer.removeListener("update:state", listener);
    },
  };
}

module.exports = { createDesktopUpdatePreloadBridge };
