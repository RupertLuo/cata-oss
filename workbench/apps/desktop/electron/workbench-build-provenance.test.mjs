import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { resolveRunProfile } from "./run-profile.mjs";
import { embeddedWorkbenchBuildProvenance } from "./workbench-build-provenance.mjs";

test("loads only a formal build-time embedded Workbench commit", () => {
  const formal = resolveRunProfile("formal-release", { isPackaged: true });
  assert.deepEqual(embeddedWorkbenchBuildProvenance({
    packageMetadata: { catalystWorkbenchCommit: "a".repeat(40) },
    runProfile: formal,
    packagedMode: "formal-release",
  }), { buildCommit: "a".repeat(40) });
  assert.throws(() => embeddedWorkbenchBuildProvenance({
    packageMetadata: {},
    runProfile: formal,
    packagedMode: "formal-release",
  }), /trusted Workbench build provenance/u);
  assert.throws(() => embeddedWorkbenchBuildProvenance({
    packageMetadata: { catalystWorkbenchCommit: "not-a-commit" },
    runProfile: formal,
    packagedMode: "formal-release",
  }), /trusted Workbench build provenance/u);
});

test("development and noncanonical adhoc builds have no Workbench commit", () => {
  assert.equal(embeddedWorkbenchBuildProvenance({
    packageMetadata: { catalystWorkbenchCommit: "b".repeat(40) },
    runProfile: resolveRunProfile("development", { isPackaged: false }),
    packagedMode: null,
  }), null);
  assert.equal(embeddedWorkbenchBuildProvenance({
    packageMetadata: {},
    runProfile: resolveRunProfile("e2e", { isPackaged: true }),
    packagedMode: "adhoc",
  }), null);
});

test("canonical adhoc provenance survives the packaged E2E runtime override", () => {
  assert.deepEqual(embeddedWorkbenchBuildProvenance({
    packageMetadata: { catalystWorkbenchCommit: "b".repeat(40) },
    runProfile: resolveRunProfile("e2e", { isPackaged: true }),
    packagedMode: "adhoc",
  }), { buildCommit: "b".repeat(40) });
  assert.throws(() => embeddedWorkbenchBuildProvenance({
    packageMetadata: { catalystWorkbenchCommit: "not-a-commit" },
    runProfile: resolveRunProfile("adhoc", { isPackaged: true }),
    packagedMode: "adhoc",
  }), /invalid Workbench build provenance/u);
});

test("formal provenance survives the packaged E2E runtime override", () => {
  assert.deepEqual(embeddedWorkbenchBuildProvenance({
    packageMetadata: { catalystWorkbenchCommit: "a".repeat(40) },
    runProfile: resolveRunProfile("e2e", { isPackaged: true }),
    packagedMode: "formal-release",
  }), { buildCommit: "a".repeat(40) });
});

test("Main separates embedded Workbench provenance from verified vendor identity", async () => {
  const source = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(source, /workbenchBuildProvenance = embeddedWorkbenchBuildProvenance/u);
  assert.match(source, /packagedMode: packagedRunProfileMode/u);
  const diagnostics = await readFile(new URL("./diagnostics-ipc.mjs", import.meta.url), "utf8");
  assert.match(diagnostics, /\.\.\.\(workbenchBuildProvenance \?\? \{\}\)/u);
  assert.match(diagnostics, /protocolVersion:\s*getVendor\(\)\?\.buildIdentity\.protocolVersion \?\? null/u);
  assert.doesNotMatch(diagnostics, /process\.env\.[A-Z_]*COMMIT/u);
  assert.doesNotMatch(source, /process\.env\.[A-Z_]*COMMIT/u);
});
