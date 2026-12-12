// Boundary: A-share content-gate regression tests; validates research evidence failures, not Word formatting.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { verifyAshareContentApproval } from "../scripts/verify-content-approval.mjs";

async function fixture(root) {
  const content = path.join(root, "report.md");
  const markdown = "# A股可比公司报告\n\n表1：主可比结论\n\n| 公司 | 结论 |\n| --- | --- |\n| 示例公司 | 主可比 |\n\n资料来源：s1，年报业务概览。\n";
  await writeFile(content, markdown, "utf8");
  const sha256 = createHash("sha256").update(markdown).digest("hex");
  const approval = {
    schema_version: 2,
    skill_id: "find-a-share-comps",
    frozen_content: { path: content, sha256 },
    sources: [{
      source_id: "s1",
      url: "https://example.com/annual-report.pdf",
      source_type: "annual_report",
      opened: true,
      locator: "第88页，合并利润表",
    }],
    claims: [{
      claim_id: "c1",
      entity: "示例公司",
      period: "2025FY",
      metric: "revenue",
      scope: "consolidated",
      unit: "CNY million",
      value: 100,
      status: "verified",
      disposition: "confirmed",
      materiality: "critical",
      kind: "financial",
      source_refs: ["s1"],
    }, {
      claim_id: "c2",
      entity: "示例公司",
      period: "current",
      metric: "business_overlap",
      scope: "core_product",
      unit: "qualitative",
      statement: "核心产品直接重合",
      status: "verified",
      disposition: "confirmed",
      materiality: "critical",
      source_refs: ["s1"],
    }, {
      claim_id: "c3",
      entity: "示例公司二",
      period: "current",
      metric: "business_overlap",
      scope: "core_product",
      unit: "qualitative",
      statement: "核心产品直接重合",
      status: "verified",
      disposition: "confirmed",
      materiality: "critical",
      source_refs: ["s1"],
    }, {
      claim_id: "c4",
      entity: "示例公司三",
      period: "current",
      metric: "business_overlap",
      scope: "core_product",
      unit: "qualitative",
      statement: "核心产品直接重合",
      status: "verified",
      disposition: "confirmed",
      materiality: "critical",
      source_refs: ["s1"],
    }],
    peer_decisions: [
      { entity: "示例公司", decision: "primary", overlap_claim_ids: ["c2"] },
      { entity: "示例公司二", decision: "primary", overlap_claim_ids: ["c3"] },
      { entity: "示例公司三", decision: "primary", overlap_claim_ids: ["c4"] },
    ],
  };
  const approvalPath = path.join(root, "content-approval.json");
  await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
  return { content, approval, approvalPath };
}

test("valid evidence returns content_approved", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approvalPath } = await fixture(root);
    const result = await verifyAshareContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.status, "content_approved");
    assert.equal(result.delivery_status, "verified_complete");
    assert.equal(result.table_count, 1);
    assert.equal(result.table_cell_count, 4);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("conflicting values for one fact key are rejected", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.claims.push({ ...approval.claims[0], claim_id: "c-conflict", value: 999 });
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /Conflicting values/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an unverified claim can be excluded without blocking verified peers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.sources.push({
      source_id: "s2",
      url: "https://example.com/secondary-report.html",
      source_type: "secondary_report",
      opened: true,
      locator: "业务概览",
    });
    approval.claims.push({
      claim_id: "c5",
      entity: "待核实公司",
      period: "current",
      metric: "business_overlap",
      scope: "core_product",
      unit: "qualitative",
      statement: "仅有搜索线索",
      status: "unverified",
      disposition: "excluded",
      source_refs: ["s2"],
    }, {
      claim_id: "c6",
      entity: "背景公司",
      period: "current",
      metric: "industry_context",
      scope: "market",
      unit: "qualitative",
      statement: "二手来源仅支持背景判断",
      status: "inference",
      disposition: "context",
      source_refs: ["s2"],
    });
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyAshareContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.status, "content_approved");
    assert.equal(result.delivery_status, "verified_complete");
    assert.equal(result.excluded_claim_count, 1);
    assert.equal(result.context_claim_count, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("unverified claims cannot remain in delivered context", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.claims[1].status = "unverified";
    approval.claims[1].disposition = "context";
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /must be excluded/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("secondary-only claims cannot be presented as confirmed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.sources[0].source_type = "secondary_report";
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /Confirmed claim .* lacks a primary source/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("fewer than three verified primary peers returns verified_partial", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.peer_decisions[1].decision = "adjacent";
    approval.peer_decisions[2].decision = "excluded";
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyAshareContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.delivery_status, "verified_partial");
    assert.equal(result.primary_peer_count, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("no verified primary peer returns evidence_gap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    for (const peer of approval.peer_decisions) peer.decision = "adjacent";
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyAshareContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.delivery_status, "evidence_gap");
    assert.equal(result.primary_peer_count, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("stale content hash is rejected", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approvalPath } = await fixture(root);
    await writeFile(content, "# changed\n", "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /hash does not match/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("content approval rejects a table wider than the Word contract", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    const markdown = "表1：超宽矩阵\n\n| A | B | C | D | E | F | G |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 | 5 | 6 | 7 |\n\n资料来源：s1。\n";
    await writeFile(content, markdown, "utf8");
    approval.frozen_content.sha256 = createHash("sha256").update(markdown).digest("hex");
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /at most 6 columns.*before content approval/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("content approval rejects blank table cells", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    const markdown = "表1：空值矩阵\n\n| 公司 | 指标 |\n| --- | --- |\n| 示例公司 |  |\n\n资料来源：s1。\n";
    await writeFile(content, markdown, "utf8");
    approval.frozen_content.sha256 = createHash("sha256").update(markdown).digest("hex");
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /is empty/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("content approval rejects reports without a populated comparison table", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    const markdown = "# A股可比公司报告\n";
    await writeFile(content, markdown, "utf8");
    approval.frozen_content.sha256 = createHash("sha256").update(markdown).digest("hex");
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /at least one non-empty comparison table/u,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("content approval rejects a table without an adjacent frozen caption", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    const markdown = "# A股可比公司报告\n\n| 公司 | 结论 |\n| --- | --- |\n| 示例公司 | 主可比 |\n\n资料来源：s1，年报业务概览。\n";
    await writeFile(content, markdown, "utf8");
    approval.frozen_content.sha256 = createHash("sha256").update(markdown).digest("hex");
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /table 1.*caption.*before content approval/iu,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("content approval rejects a table without an adjacent frozen source line", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ashare-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    const markdown = "# A股可比公司报告\n\n表1：主可比结论\n\n| 公司 | 结论 |\n| --- | --- |\n| 示例公司 | 主可比 |\n";
    await writeFile(content, markdown, "utf8");
    approval.frozen_content.sha256 = createHash("sha256").update(markdown).digest("hex");
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(
      verifyAshareContentApproval({ approvalPath, frozenContentPath: content }),
      /table 1.*source line.*before content approval/iu,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});
