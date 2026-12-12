import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { finalizeGate, initializeGate, verifyFrozenInputs } from "../scripts/delivery-gate.mjs";

async function fixture() {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "agreement-delivery-gate-"));
  const inspection = path.join(workspace, "source-inspection.json");
  const ledger = path.join(workspace, "finding-ledger.json");
  const review = path.join(workspace, "review.md");
  await Promise.all([
    writeFile(inspection, "{}\n", "utf8"),
    writeFile(ledger, "{}\n", "utf8"),
    writeFile(review, "# Review\n", "utf8"),
  ]);
  return { workspace, inspection, ledger, review };
}

const passingLedger = async () => ({ passed: true, errors: [] });

test("freezes all three business inputs and rejects later mutation", async () => {
  const value = await fixture();
  try {
    const state = await initializeGate(
      { workspace: value.workspace, inspectionPath: value.inspection, ledgerPath: value.ledger, reviewPath: value.review },
      passingLedger,
    );
    assert.equal(state.status, "frozen");
    await verifyFrozenInputs({ workspace: value.workspace }, passingLedger);
    await writeFile(value.review, "# changed\n", "utf8");
    await assert.rejects(
      verifyFrozenInputs({ workspace: value.workspace }, passingLedger),
      /Frozen input changed after init: review_markdown/u,
    );
  } finally {
    await rm(value.workspace, { recursive: true });
  }
});

test("finalize records only a current passing correspondence approval", async () => {
  const value = await fixture();
  try {
    await initializeGate(
      { workspace: value.workspace, inspectionPath: value.inspection, ledgerPath: value.ledger, reviewPath: value.review },
      passingLedger,
    );
    const deliveryMap = path.join(value.workspace, "delivery-map.json");
    const output = path.join(value.workspace, "delivery-correspondence-approval.json");
    await writeFile(deliveryMap, "{}\n", "utf8");
    const state = await finalizeGate(
      { workspace: value.workspace, deliveryMapPath: deliveryMap, correspondenceOutput: output },
      {
        validateLedger: passingLedger,
        validateCorrespondence: async ({ outputPath }) => {
          await writeFile(outputPath, '{"passed":true}\n', "utf8");
          return { passed: true, errors: [] };
        },
      },
    );
    assert.equal(state.status, "complete");
    assert.equal(JSON.parse(await readFile(output, "utf8")).passed, true);
  } finally {
    await rm(value.workspace, { recursive: true });
  }
});

test("report-only delivery keeps derivative gate materials private without reopening scope", async () => {
  const skill = await readFile(path.resolve(import.meta.dirname, "..", "SKILL.md"), "utf8");
  assert.match(skill, /仅报告|只交付.*报告/u);
  assert.match(skill, /客户输出目录最终只保留独立审阅报告/u);
  assert.match(skill, /协议派生件.*agreement-delivery-manifest\.json.*PRIVATE_WORK/su);
  assert.match(skill, /不得重新讨论交付范围/u);
  assert.match(skill, /重新物化同一个精确包一次/u);
});
