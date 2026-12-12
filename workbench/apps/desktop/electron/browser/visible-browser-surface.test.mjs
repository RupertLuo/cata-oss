import assert from "node:assert/strict";
import test from "node:test";

import { VisibleBrowserSurface } from "./visible-browser-surface.mjs";

const VIEWPORT = { x: 0, y: 0, width: 1280, height: 800 };

function createWindow() {
  const views = [];
  return {
    addBrowserView(view) {
      views.push(view);
    },
    getBrowserViews() {
      return views;
    },
    removeBrowserView(view) {
      const index = views.indexOf(view);
      if (index >= 0) views.splice(index, 1);
    },
    setTopBrowserView(view) {
      this.topView = view;
    },
  };
}

function createView() {
  return {
    setAutoResize(options) {
      this.autoResize = options;
    },
    setBounds(bounds) {
      this.bounds = bounds;
    },
  };
}

test("visible surface retains ownership until its session is explicitly changed", () => {
  const win = createWindow();
  const surface = new VisibleBrowserSurface(() => win);
  const articleView = createView();
  const qccView = createView();

  surface.show("selected-channel:article:1", VIEWPORT, articleView);

  assert.deepEqual(surface.snapshot(), { visible: true, session: "selected-channel:article:1" });
  assert.deepEqual(win.getBrowserViews(), [articleView]);
  assert.equal(surface.resize("followed-companies-qcc", VIEWPORT, qccView), false);
  assert.deepEqual(win.getBrowserViews(), [articleView]);
  assert.equal(surface.hide("followed-companies-qcc"), false);
  assert.equal(surface.close("selected-channel:article:1"), true);
  assert.deepEqual(surface.snapshot(), { visible: false, session: null });
  assert.deepEqual(win.getBrowserViews(), []);
});
