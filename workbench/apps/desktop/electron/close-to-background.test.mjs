import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installCloseToBackground } from "./close-to-background.mjs";

test("closing hides the window without ending work; explicit quit can close it", () => {
  const window = new EventEmitter();
  let hidden = 0;
  let prevented = 0;
  let quitting = false;
  window.hide = () => hidden++;
  const dispose = installCloseToBackground(window, { allowClose: () => quitting });
  const event = { preventDefault: () => prevented++ };
  window.emit("close", event);
  assert.deepEqual({ hidden, prevented }, { hidden: 1, prevented: 1 });
  quitting = true;
  window.emit("close", event);
  assert.deepEqual({ hidden, prevented }, { hidden: 1, prevented: 1 });
  dispose();
  assert.equal(window.listenerCount("close"), 0);
});
