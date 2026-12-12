// Boundary: Comparable-transactions content-gate tests; validates evidence and sample math, never Word formatting.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { verifyTransactionContentApproval } from "../scripts/verify-content-approval.mjs";

async function fixture(root) {
  const content = path.join(root, "report.md");
  const body = "# 并购可比交易报告\n";
  await writeFile(content, body, "utf8");
  const sha256 = createHash("sha256").update(body).digest("hex");
  const source = (id) => ({ source_id: id, url: `https://example.com/${id}.pdf`, source_type: "transaction_report", opened: true, locator: "第10页" });
  const item = (id, value, date = "2025-01-01") => ({
    case_id: id, decision: "include", control_acquired: true, announcement_date: date,
    source_refs: [id],
    metrics: [{ metric: "PE", value, reliable: true, numerator_basis: "100%股权价值", denominator_basis: "LTM净利润", period: "LTM", currency: "CNY", numerator_source_id: id, denominator_source_id: id }],
  });
  const approval = {
    schema_version: 2, skill_id: "find-ma-comparable-transactions",
    frozen_content: { path: content, sha256 },
    cutoff_date: "2026-01-01", window_years: 3, three_year_eligible_count: 3,
    sources: [source("s1"), source("s2"), source("s3")],
    cases: [item("s1", 10), item("s2", 20), item("s3", 30)],
    statistics: [{ metric: "PE", case_ids: ["s1", "s2", "s3"], min: 10, max: 30, median: 20 }],
  };
  const approvalPath = path.join(root, "content-approval.json");
  await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
  return { content, approval, approvalPath };
}

async function rejectsAfterChange(mutator, pattern) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ma-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    mutator(approval);
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(verifyTransactionContentApproval({ approvalPath, frozenContentPath: content }), pattern);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("valid approval passes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ma-content-"));
  try {
    const { content, approvalPath } = await fixture(root);
    const result = await verifyTransactionContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.status, "content_approved");
    assert.equal(result.delivery_status, "verified_partial");
    assert.equal(result.included_case_count, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("five included cases with reliable statistics returns verified_complete", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ma-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    for (const [id, value] of [["s4", 40], ["s5", 50]]) {
      approval.sources.push({ source_id: id, url: `https://example.com/${id}.pdf`, source_type: "transaction_report", opened: true, locator: "第10页" });
      approval.cases.push({
        case_id: id, decision: "include", control_acquired: true, announcement_date: "2025-01-01", source_refs: [id],
        metrics: [{ metric: "PE", value, reliable: true, numerator_basis: "100%股权价值", denominator_basis: "LTM净利润", period: "LTM", currency: "CNY", numerator_source_id: id, denominator_source_id: id }],
      });
    }
    approval.three_year_eligible_count = 5;
    approval.statistics[0] = { metric: "PE", case_ids: ["s1", "s2", "s3", "s4", "s5"], min: 10, max: 50, median: 30 };
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyTransactionContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.delivery_status, "verified_complete");
    assert.equal(result.included_case_count, 5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("included case outside the declared window is rejected", () => rejectsAfterChange(
  (approval) => { approval.cases[0].announcement_date = "2020-01-01"; },
  /outside the declared window/u,
));

test("excluded case cannot enter statistics", () => rejectsAfterChange(
  (approval) => { approval.cases[1].decision = "exclude"; approval.cases[1].exclusion_reason = "证据不足"; },
  /includes excluded/u,
));

test("wrong median is rejected", () => rejectsAfterChange(
  (approval) => { approval.statistics[0].median = 999; },
  /median is incorrect/u,
));

test("unsupported five-year expansion is rejected", () => rejectsAfterChange(
  (approval) => { approval.window_years = 5; approval.three_year_eligible_count = 5; },
  /Five-year expansion/u,
));

test("weak case can be excluded without blocking the remaining sample", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ma-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.sources.push({ source_id: "s4", url: "https://example.com/s4.pdf", source_type: "secondary_report", opened: true, locator: "第2页" });
    approval.cases.push({ case_id: "s4", decision: "exclude", exclusion_reason: "只有二手摘要，无法确认控制权", source_refs: ["s4"], metrics: [] });
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyTransactionContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.status, "content_approved");
    assert.equal(result.delivery_status, "verified_partial");
    assert.equal(result.excluded_case_count, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("zero included cases returns evidence_gap without fabricated statistics", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ma-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    for (const item of approval.cases) {
      item.decision = "exclude";
      item.exclusion_reason = "一手披露不足";
    }
    approval.statistics = [];
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyTransactionContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.delivery_status, "evidence_gap");
    assert.equal(result.included_case_count, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
