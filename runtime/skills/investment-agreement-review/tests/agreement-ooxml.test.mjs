// Boundary: Regression tests for the Skill-local strict agreement OOXML writer; verifies only approved deterministic actions, anchor failures, preservation, and source safety.

import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { inspectDocx } from "../scripts/ooxml-inspection-core.mjs";

const execFile = promisify(execFileCallback);
const PYTHON = process.env.DOCUMENTS_PYTHON_BIN;
const PACKAGES = process.env.DOCUMENTS_PYTHON_PACKAGES;
if (!PYTHON) throw new Error("DOCUMENTS_PYTHON_BIN must be provided by the test harness");
const WRITER = path.resolve(import.meta.dirname, "../scripts/agreement_ooxml.py");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function fingerprint(file) {
  return sha256(await readFile(file));
}

async function sourceFixture(root, body) {
  const document = path.join(root, "投资协议.docx");
  const env = { ...process.env };
  if (PACKAGES) env.PYTHONPATH = env.PYTHONPATH ? `${PACKAGES}${path.delimiter}${env.PYTHONPATH}` : PACKAGES;
  await execFile(PYTHON, [
    "-c",
    [
      "import sys",
      "from docx import Document",
      "out, body = sys.argv[1], sys.argv[2]",
      "doc = Document()",
      "for raw in body.split('\\n\\n'):",
      "    text = raw.strip().lstrip('#').strip()",
      "    if text: doc.add_paragraph(text)",
      "doc.save(out)",
    ].join("\n"),
    document,
    body,
  ], { encoding: "utf8", env });
  return document;
}

async function runWriter({ root, source, actions }) {
  const inspected = await inspectDocx(source, { sourceId: "source-001" });
  const inspection = path.join(root, "inspection.json");
  const ledger = path.join(root, "ledger.json");
  const output = path.join(root, "output");
  const manifest = path.join(root, "manifest.json");
  await mkdir(output);
  await writeFile(inspection, `${JSON.stringify({ sources: [inspected.record] }, null, 2)}\n`, "utf8");
  await writeFile(ledger, `${JSON.stringify({ findings: actions }, null, 2)}\n`, "utf8");
  const env = { ...process.env };
  if (PACKAGES) env.PYTHONPATH = env.PYTHONPATH ? `${PACKAGES}${path.delimiter}${env.PYTHONPATH}` : PACKAGES;
  let error = null;
  try {
    await execFile(PYTHON, [
      WRITER,
      "--inspection", inspection,
      "--ledger", ledger,
      "--output-dir", output,
      "--author", "测试审阅人",
      "--initials", "CS",
      "--manifest", manifest,
    ], { encoding: "utf8", env });
  } catch (caught) {
    error = caught;
  }
  return {
    error,
    manifest: JSON.parse(await readFile(manifest, "utf8")),
    inspection: inspected,
    output,
  };
}

function action({ id, type, sourceHash, locator, anchor, findText, replaceText }) {
  return {
    finding_id: id,
    approval: { status: "approved" },
    action: {
      type,
      comment_text: `请复核 ${id}`,
      target: {
        source_id: "source-001",
        source_sha256: sourceHash,
        locator,
        anchor_quote: anchor,
        ...(type === "tracked_edit" ? {
          find_text: findText,
          replace_text: replaceText,
          expected_matches: 1,
        } : {}),
      },
    },
  };
}

test("unique anchors create one native comment and one exact delete/insert pair without changing the source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agreement-ooxml-test-"));
  try {
    const source = await sourceFixture(root, `# 投资协议\n\n交割日为2026年8月1日。\n\n本轮投资金额为1000万元。\n\n第三段保留条款。\n`);
    const before = await fingerprint(source);
    const inspected = await inspectDocx(source, { sourceId: "source-001" });
    const commentTarget = inspected.located_records.find((item) => item.text.includes("交割日为"));
    const editTarget = inspected.located_records.find((item) => item.text.includes("1000万元"));
    const result = await runWriter({
      root,
      source,
      actions: [
        action({ id: "P1-001", type: "comment", sourceHash: before, locator: commentTarget.locator, anchor: "交割日为2026年8月1日" }),
        action({ id: "P1-002", type: "tracked_edit", sourceHash: before, locator: editTarget.locator, anchor: "本轮投资金额为1000万元", findText: "1000万元", replaceText: "壹仟万元" }),
      ],
    });
    assert.equal(result.error, null);
    assert.equal(result.manifest.status, "complete");
    assert.equal(await fingerprint(source), before);
    const output = result.manifest.outputs[0];
    assert.equal(output.status, "published");
    assert.equal(output.initial_comments, 0);
    assert.equal(output.final_comments, 2);
    assert.equal(output.initial_revisions, 0);
    assert.equal(output.final_revisions, 2);
    const derivative = await inspectDocx(output.final_path, { sourceId: "source-001" });
    assert.equal(derivative.record.comments.length, 2);
    assert.deepEqual(derivative.record.revisions.map((item) => item.type), ["del", "ins"]);
    assert.deepEqual(derivative.record.revisions.map((item) => item.text), ["1000万元", "壹仟万元"]);
    assert.equal(result.manifest.actions.every((item) => item.status === "written"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a duplicate anchor fails closed and retains only an explicitly marked failed draft", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agreement-ooxml-test-"));
  try {
    const source = await sourceFixture(root, `# 投资协议\n\n重复锚点需要复核。\n\n重复锚点需要复核。\n`);
    const before = await fingerprint(source);
    const inspected = await inspectDocx(source, { sourceId: "source-001" });
    const target = inspected.located_records.find((item) => item.text === "重复锚点需要复核。");
    const result = await runWriter({
      root,
      source,
      actions: [action({ id: "P1-003", type: "comment", sourceHash: before, locator: target.locator, anchor: "重复锚点需要复核" })],
    });
    assert.notEqual(result.error, null);
    assert.equal(result.manifest.status, "failed");
    assert.match(result.manifest.error, /exactly once/u);
    assert.equal(await fingerprint(source), before);
    assert.equal(result.manifest.outputs[0].status, "failed");
    assert.match(path.basename(result.manifest.outputs[0].working_path), /^WORKING-DRAFT-FAILED-/u);
    assert.deepEqual((await readdir(result.output)).filter((name) => !name.startsWith("WORKING-DRAFT-FAILED-")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing anchor fails closed and never publishes a derivative", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agreement-ooxml-test-"));
  try {
    const source = await sourceFixture(root, `# 投资协议\n\n唯一原文。\n`);
    const before = await fingerprint(source);
    const inspected = await inspectDocx(source, { sourceId: "source-001" });
    const target = inspected.located_records.find((item) => item.text === "唯一原文。");
    const result = await runWriter({
      root,
      source,
      actions: [action({ id: "P1-004", type: "comment", sourceHash: before, locator: target.locator, anchor: "不存在的锚点" })],
    });
    assert.notEqual(result.error, null);
    assert.equal(result.manifest.status, "failed");
    assert.equal(result.manifest.outputs.some((item) => item.status === "published"), false);
    assert.equal(await fingerprint(source), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing comments and revisions are preserved when a later derivative adds one comment", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agreement-ooxml-test-"));
  try {
    const source = await sourceFixture(root, `# 投资协议\n\n第一处评论。\n\n金额原为100元。\n\n后续独立评论。\n`);
    const sourceHash = await fingerprint(source);
    const firstInspection = await inspectDocx(source, { sourceId: "source-001" });
    const firstComment = firstInspection.located_records.find((item) => item.text === "第一处评论。");
    const firstEdit = firstInspection.located_records.find((item) => item.text === "金额原为100元。");
    const firstRoot = path.join(root, "first");
    await mkdir(firstRoot);
    const first = await runWriter({
      root: firstRoot,
      source,
      actions: [
        action({ id: "P1-005", type: "comment", sourceHash, locator: firstComment.locator, anchor: "第一处评论" }),
        action({ id: "P1-006", type: "tracked_edit", sourceHash, locator: firstEdit.locator, anchor: "金额原为100元", findText: "100元", replaceText: "壹佰元" }),
      ],
    });
    assert.equal(first.manifest.status, "complete");
    const derivative = first.manifest.outputs[0].final_path;
    const derivativeHash = await fingerprint(derivative);
    const secondInspection = await inspectDocx(derivative, { sourceId: "source-001" });
    const later = secondInspection.located_records.find((item) => item.text === "后续独立评论。");
    const secondRoot = path.join(root, "second");
    await mkdir(secondRoot);
    const second = await runWriter({
      root: secondRoot,
      source: derivative,
      actions: [action({ id: "P1-007", type: "comment", sourceHash: derivativeHash, locator: later.locator, anchor: "后续独立评论" })],
    });
    assert.equal(second.manifest.status, "complete");
    const output = second.manifest.outputs[0];
    assert.equal(output.initial_comments, 2);
    assert.equal(output.final_comments, 3);
    assert.equal(output.initial_revisions, 2);
    assert.equal(output.final_revisions, 2);
    assert.equal(await fingerprint(derivative), derivativeHash);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
