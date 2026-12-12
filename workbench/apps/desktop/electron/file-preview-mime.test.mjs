import assert from "node:assert/strict";
import test from "node:test";

import { mimeTypeFor } from "./native-file-ipc.mjs";

test("serves SVG previews with the browser-decodable SVG MIME type", () => {
  assert.equal(mimeTypeFor("preview.SVG"), "image/svg+xml");
});
