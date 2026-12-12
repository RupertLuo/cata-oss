import assert from "node:assert/strict";
import test from "node:test";

import { configureContentBrowserNetwork } from "./content-browser-network.mjs";

test("uses HTTP/1.1 compatibility for content sites with broken HTTP/2 streams", () => {
  const switches = [];
  configureContentBrowserNetwork({
    commandLine: {
      appendSwitch(name) {
        switches.push(name);
      },
    },
  });

  assert.deepEqual(switches, ["disable-http2"]);
});
