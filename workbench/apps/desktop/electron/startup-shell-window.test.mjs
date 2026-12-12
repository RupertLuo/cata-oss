import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  createStartupShellWindow,
  VISIBLE_SHELL_FALLBACK_MS,
} from "./startup-shell-window.mjs";

const startupShellSource = await readFile(
  new URL("./startup-shell/index.html", import.meta.url),
  "utf8",
);

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.destroyed = false;
    this.visible = false;
    this.loaded = null;
    this.stopCalls = 0;
    this.webContents = {
      stop: () => {
        this.stopCalls += 1;
      },
    };
  }

  close() {
    this.destroyed = true;
    this.emit("closed");
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  loadFile(file) {
    this.loaded = file;
    return Promise.resolve();
  }
  show() {
    this.visible = true;
  }
}

test("uses a sandboxed local shell and a ten-second visibility fallback", async () => {
  let fallback;
  let window;
  class CapturedWindow extends FakeWindow {
    constructor(options) {
      super(options);
      window = this;
    }
  }
  const shell = createStartupShellWindow({
    BrowserWindowClass: CapturedWindow,
    htmlPath: path.resolve("startup-shell.html"),
    setTimer: (callback, delay) => {
      fallback = { callback, delay };
      return 1;
    },
    clearTimer: () => undefined,
  });
  await shell.ready;
  assert.equal(shell.window, window);
  assert.equal(fallback.delay, VISIBLE_SHELL_FALLBACK_MS);
  assert.equal(window.visible, false);
  fallback.callback();
  assert.equal(window.visible, true);
  shell.close();
});

test("keeps final main-window options while forcing a sandboxed startup document", () => {
  let window;
  class CapturedWindow extends FakeWindow {
    constructor(options) {
      super(options);
      window = this;
    }
  }
  const shell = createStartupShellWindow({
    BrowserWindowClass: CapturedWindow,
    htmlPath: path.resolve("startup-shell.html"),
    windowOptions: {
      width: 1360,
      resizable: true,
      webPreferences: { preload: "/trusted/preload.cjs", sandbox: false },
    },
    setTimer: () => 1,
    clearTimer: () => undefined,
  });

  assert.equal(window.options.width, 1360);
  assert.equal(window.options.resizable, true);
  assert.equal(window.options.backgroundColor, "#ffffff");
  assert.equal(window.options.webPreferences.preload, "/trusted/preload.cjs");
  assert.equal(window.options.webPreferences.sandbox, true);
  shell.finish();
  assert.equal(window.destroyed, false);
  assert.equal(window.visible, true);
});

test("matches the default light login surface instead of flashing a dark screen", () => {
  assert.match(startupShellSource, /color-scheme:\s*light/u);
  assert.match(startupShellSource, /background:\s*#fff(?:fff)?/u);
  assert.doesNotMatch(startupShellSource, /#111318/u);
});

test("shows on ready-to-show without waiting for the fallback", () => {
  let window;
  class CapturedWindow extends FakeWindow {
    constructor(options) {
      super(options);
      window = this;
    }
  }
  const shell = createStartupShellWindow({
    BrowserWindowClass: CapturedWindow,
    htmlPath: path.resolve("startup-shell.html"),
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  assert.equal(window.options.webPreferences.sandbox, true);
  assert.equal(window.visible, false);
  window.emit("ready-to-show");
  assert.equal(window.visible, true);
  shell.close();
});

test("stops a hung startup document at ten seconds and lets bootstrap continue", async () => {
  let fallback;
  let window;
  class HungWindow extends FakeWindow {
    constructor(options) {
      super(options);
      window = this;
    }
    loadFile(file) {
      this.loaded = file;
      return new Promise(() => {});
    }
  }
  const shell = createStartupShellWindow({
    BrowserWindowClass: HungWindow,
    htmlPath: path.resolve("startup-shell.html"),
    setTimer: (callback, delay) => {
      fallback = { callback, delay };
      return 1;
    },
    clearTimer: () => undefined,
  });

  assert.equal(fallback.delay, VISIBLE_SHELL_FALLBACK_MS);
  fallback.callback();
  assert.deepEqual(await shell.ready, { status: "timed-out" });
  assert.equal(window.stopCalls, 1);
  assert.equal(window.visible, true);
});
