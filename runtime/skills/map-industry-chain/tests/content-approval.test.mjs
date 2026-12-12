import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { verifyIndustryChainContentApproval } from "../scripts/verify-content-approval.mjs";

async function fixture(root) {
  const content = path.join(root, "report.md");
  const body = "# 产业链图谱\n";
  await writeFile(content, body, "utf8");
  const sha256 = createHash("sha256").update(body).digest("hex");
  const approval = {
    schema_version: 2, skill_id: "map-industry-chain", frozen_content: { path: content, sha256 },
    sources: [{ source_id: "s1", url: "https://example.com/report.pdf", source_type: "company_filing", opened: true, locator: "第12页" }],
    classifications: [{ classification_id: "c1", company: "示例公司", product: "核心部件", layer: "upstream", role: "供应商", geography: "中国", as_of: "2026-07-29", status: "confirmed", in_confirmed_matrix: true, source_refs: ["s1"] }],
    commercial_claims: [{ claim_id: "q1", kind: "customer", statement: "向客户供应核心部件", status: "confirmed", in_confirmed_matrix: true, source_refs: ["s1"] }],
  };
  const approvalPath = path.join(root, "content-approval.json");
  await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
  return { content, approval, approvalPath };
}

async function rejectsAfterChange(mutator, pattern) {
  const root = await mkdtemp(path.join(os.tmpdir(), "chain-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    mutator(approval);
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    await assert.rejects(verifyIndustryChainContentApproval({ approvalPath, frozenContentPath: content }), pattern);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("valid classification approval passes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chain-content-"));
  try {
    const { content, approvalPath } = await fixture(root);
    const result = await verifyIndustryChainContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.status, "content_approved");
    assert.equal(result.delivery_status, "verified_complete");
    assert.equal(result.confirmed_classification_count, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("secondary-only confirmed classification is rejected", () => rejectsAfterChange(
  (approval) => { approval.sources[0].source_type = "secondary_report"; },
  /lacks a direct primary source/u,
));

test("candidate classification cannot enter confirmed matrix", () => rejectsAfterChange(
  (approval) => { approval.classifications[0].status = "candidate"; },
  /cannot enter the confirmed matrix/u,
));

test("unverified commercial relationship cannot enter confirmed matrix", () => rejectsAfterChange(
  (approval) => { approval.commercial_claims[0].status = "unverified"; },
  /cannot enter the confirmed matrix/u,
));

test("candidate and unverified relationship are downgraded without blocking confirmed core", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chain-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.sources.push({ source_id: "s2", url: "https://example.com/secondary.pdf", source_type: "secondary_report", opened: true, locator: "第6页" });
    approval.classifications.push({ classification_id: "c2", company: "候选公司", product: "候选部件", layer: "midstream", role: "候选供应商", geography: "中国", as_of: "2026-07-29", status: "candidate", in_confirmed_matrix: false, source_refs: ["s2"] });
    approval.commercial_claims.push({ claim_id: "q2", kind: "customer", statement: "客户关系尚无直接披露", status: "unverified", in_confirmed_matrix: false, source_refs: ["s2"] });
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyIndustryChainContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.status, "content_approved");
    assert.equal(result.delivery_status, "verified_partial");
    assert.equal(result.candidate_classification_count, 1);
    assert.equal(result.unverified_commercial_claim_count, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("no confirmed classification returns evidence_gap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "chain-content-"));
  try {
    const { content, approval, approvalPath } = await fixture(root);
    approval.sources[0].source_type = "secondary_report";
    approval.classifications[0].status = "candidate";
    approval.classifications[0].in_confirmed_matrix = false;
    approval.commercial_claims[0].status = "unverified";
    approval.commercial_claims[0].in_confirmed_matrix = false;
    await writeFile(approvalPath, `${JSON.stringify(approval)}\n`, "utf8");
    const result = await verifyIndustryChainContentApproval({ approvalPath, frozenContentPath: content });
    assert.equal(result.delivery_status, "evidence_gap");
    assert.equal(result.confirmed_classification_count, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
