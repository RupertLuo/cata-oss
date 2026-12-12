import assert from "node:assert/strict";
import test from "node:test";

import { assertNoRetiredOfficeCliSkills } from "./skill-source-inventory.mjs";

test("rejects retired OfficeCLI Skills before a new source lock can be written", () => {
  assert.throws(
    () => assertNoRetiredOfficeCliSkills([
      "documents",
      "officecli-xlsx",
      "officecli-financial-model",
      "cata-officecli-migration",
    ]),
    /retired OfficeCLI Skills remain in the publish catalog: cata-officecli-migration, officecli-financial-model, officecli-xlsx/u,
  );
  assert.doesNotThrow(() => assertNoRetiredOfficeCliSkills(["documents", "catalyst-ppt-pro"]));
});
