import assert from "node:assert/strict";
import test from "node:test";

import { createBrowserHost } from "./browser/browser-host.mjs";

test("followed companies raw expression executes once through the existing BrowserHost", async () => {
  let executions = 0;
  class BrowserView {
    constructor() {
      this.webContents = {
        executeJavaScript: async (source) => {
          executions += 1;
          return Function(`"use strict"; return (${source});`)();
        },
        getTitle: () => "",
        getURL: () => "https://www.qcc.com/",
        loadURL: async () => undefined,
        on: () => undefined,
        setWindowOpenHandler: () => undefined,
      };
    }

    setAutoResize() {}

    setBounds() {}
  }
  const host = createBrowserHost({
    BrowserViewClass: BrowserView,
    electronSession: {},
    mainWindow: null,
  });

  const result = await host.dispatchCommand({
    id: "qcc-expression",
    action: "exec",
    code: "void 0, Promise.resolve({ state: 'logged_out' }).then(value => ({ origin: 'https://www.qcc.com', path: '/', value }))",
    session: "followed-companies-qcc",
    surface: "user-browser",
    windowMode: "background",
  });

  assert.equal(executions, 1);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, {
    origin: "https://www.qcc.com",
    path: "/",
    value: { state: "logged_out" },
  });
});
