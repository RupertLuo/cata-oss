#!/usr/bin/env node


import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PRIMARY_TYPES = new Set([
  "regulatory", "exchange", "company_filing", "annual_report", "prospectus",
  "company_website", "customer_announcement", "supplier_announcement",
]);
const LEVELS = new Set(["upstream", "midstream", "downstream", "cross_layer"]);
const STATUSES = new Set(["confirmed", "candidate", "excluded"]);

function required(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required`);
  return value.trim();
}

async function regularFile(filePath, label) {
  const absolute = path.resolve(filePath ?? "");
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  return absolute;
}

async function sha256(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function normalizedUrl(value) {
  const parsed = new URL(required(value, "source.url"));
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) if (/^(?:utm_.+|spm|from|source)$/iu.test(key)) parsed.searchParams.delete(key);
  parsed.hostname = parsed.hostname.toLowerCase();
  return parsed.toString();
}

export async function verifyIndustryChainContentApproval({ approvalPath, frozenContentPath }) {
  const absoluteApproval = await regularFile(approvalPath, "Content approval");
  const absoluteContent = await regularFile(frozenContentPath, "Frozen content");
  const approval = JSON.parse(await readFile(absoluteApproval, "utf8"));
  if (approval?.schema_version !== 2 || approval?.skill_id !== "map-industry-chain") throw new Error("Content approval schema or skill_id is invalid");
  const contentHash = await sha256(absoluteContent);
  if (path.resolve(approval.frozen_content?.path ?? "") !== absoluteContent || approval.frozen_content?.sha256 !== contentHash) {
    throw new Error("Content approval does not match frozen content");
  }
  if (!Array.isArray(approval.sources) || approval.sources.length === 0) throw new Error("sources must not be empty");
  const sources = new Map();
  const urls = new Set();
  for (const source of approval.sources) {
    const id = required(source.source_id, "source_id");
    if (sources.has(id)) throw new Error(`Duplicate source_id: ${id}`);
    const url = normalizedUrl(source.url);
    if (urls.has(url)) throw new Error(`Duplicate normalized source URL: ${url}`);
    urls.add(url);
    if (source.opened !== true) throw new Error(`Source ${id} was not opened`);
    required(source.locator, `source ${id} locator`);
    required(source.source_type, `source ${id} source_type`);
    sources.set(id, source);
  }

  if (!Array.isArray(approval.classifications) || approval.classifications.length === 0) throw new Error("classifications must not be empty");
  const classificationIds = new Set();
  const activeKeys = new Set();
  let candidateClassificationCount = 0;
  let excludedClassificationCount = 0;
  for (const item of approval.classifications) {
    const id = required(item.classification_id, "classification_id");
    if (classificationIds.has(id)) throw new Error(`Duplicate classification_id: ${id}`);
    classificationIds.add(id);
    const parts = ["company", "product", "layer", "role", "geography", "as_of"].map((field) => required(item[field], `${id}.${field}`));
    if (!LEVELS.has(item.layer)) throw new Error(`Classification ${id} has invalid layer`);
    if (!STATUSES.has(item.status)) throw new Error(`Classification ${id} has invalid status`);
    const key = parts.map((value) => value.toLowerCase()).join("\u0001");
    if (item.status !== "excluded") {
      if (activeKeys.has(key)) throw new Error(`Duplicate active company-product classification: ${id}`);
      activeKeys.add(key);
    }
    const linked = (Array.isArray(item.source_refs) ? item.source_refs : []).map((sourceId) => {
      const source = sources.get(sourceId);
      if (!source) throw new Error(`Classification ${id} references unknown source ${sourceId}`);
      return source;
    });
    if (item.status === "confirmed") {
      if (item.in_confirmed_matrix !== true) throw new Error(`Confirmed classification ${id} is missing from the confirmed matrix`);
      if (!linked.some((source) => PRIMARY_TYPES.has(source.source_type))) throw new Error(`Confirmed classification ${id} lacks a direct primary source`);
    } else if (item.in_confirmed_matrix === true) {
      throw new Error(`Unconfirmed classification ${id} cannot enter the confirmed matrix`);
    }
    if (item.status === "candidate") candidateClassificationCount += 1;
    if (item.status === "excluded") excludedClassificationCount += 1;
  }

  if (!Array.isArray(approval.commercial_claims)) throw new Error("commercial_claims must be an array");
  const claimIds = new Set();
  for (const claim of approval.commercial_claims) {
    const id = required(claim.claim_id, "claim_id");
    if (claimIds.has(id)) throw new Error(`Duplicate claim_id: ${id}`);
    claimIds.add(id);
    required(claim.kind, `${id}.kind`);
    required(claim.statement, `${id}.statement`);
    if (!new Set(["confirmed", "unverified"]).has(claim.status)) throw new Error(`Commercial claim ${id} has invalid status`);
    const linked = (Array.isArray(claim.source_refs) ? claim.source_refs : []).map((sourceId) => {
      const source = sources.get(sourceId);
      if (!source) throw new Error(`Commercial claim ${id} references unknown source ${sourceId}`);
      return source;
    });
    if (claim.status === "confirmed") {
      if (claim.in_confirmed_matrix !== true) throw new Error(`Confirmed commercial claim ${id} is missing from the confirmed matrix`);
      if (!linked.some((source) => PRIMARY_TYPES.has(source.source_type))) throw new Error(`Confirmed commercial claim ${id} lacks a direct primary source`);
    } else if (claim.in_confirmed_matrix === true) {
      throw new Error(`Unverified commercial claim ${id} cannot enter the confirmed matrix`);
    }
  }
  const confirmedClassificationCount = approval.classifications.filter((item) => item.status === "confirmed").length;
  const confirmedCommercialClaimCount = approval.commercial_claims.filter((item) => item.status === "confirmed").length;
  const unverifiedCommercialClaimCount = approval.commercial_claims.length - confirmedCommercialClaimCount;
  const deliveryStatus = confirmedClassificationCount === 0
    ? "evidence_gap"
    : candidateClassificationCount > 0 || excludedClassificationCount > 0 || unverifiedCommercialClaimCount > 0
      ? "verified_partial"
      : "verified_complete";

  return {
    status: "content_approved",
    delivery_status: deliveryStatus,
    approval_path: absoluteApproval,
    approval_sha256: await sha256(absoluteApproval),
    content_sha256: contentHash,
    confirmed_classification_count: confirmedClassificationCount,
    candidate_classification_count: candidateClassificationCount,
    excluded_classification_count: excludedClassificationCount,
    confirmed_commercial_claim_count: confirmedCommercialClaimCount,
    unverified_commercial_claim_count: unverifiedCommercialClaimCount,
  };
}

function args(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] == null) throw new Error("Usage: --approval PATH --content PATH");
    values[argv[index].slice(2)] = argv[index + 1];
  }
  return values;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const values = args(process.argv.slice(2));
  verifyIndustryChainContentApproval({ approvalPath: values.approval, frozenContentPath: values.content })
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
