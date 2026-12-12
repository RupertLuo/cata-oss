#!/usr/bin/env node

// Boundary: A-share comps content-approval verifier; validates frozen research evidence and safe claim disposition, never writes DOCX or chooses peers.

import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseMarkdownTables } from "./markdown-table-matrix.mjs";

const PRIMARY_TYPES = new Set(["regulatory", "exchange", "annual_report", "company_official", "government"]);
const FINANCIAL_TYPES = new Set(["regulatory", "exchange", "annual_report"]);
const CLAIM_STATUSES = new Set(["verified", "inference", "unverified"]);
const CLAIM_DISPOSITIONS = new Set(["confirmed", "context", "excluded"]);

async function regularFile(filePath, label) {
  const absolute = path.resolve(filePath ?? "");
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  }
  return absolute;
}

async function sha256File(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function requiredText(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required`);
  return value.trim();
}

function normalizeUrl(value) {
  const parsed = new URL(requiredText(value, "source.url"));
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(?:utm_.+|spm|from|source)$/iu.test(key)) parsed.searchParams.delete(key);
  }
  parsed.hostname = parsed.hostname.toLowerCase();
  return parsed.toString();
}

function claimKey(claim) {
  return [claim.entity, claim.period, claim.metric, claim.scope, claim.unit]
    .map((value, index) => requiredText(value, `claim key field ${index + 1}`).toLowerCase())
    .join("\u0001");
}

function referencedSources(claim, sourceById) {
  if (!Array.isArray(claim.source_refs) || claim.source_refs.length === 0) {
    throw new Error(`Claim ${claim.claim_id} has no source_refs`);
  }
  return claim.source_refs.map((id) => {
    const source = sourceById.get(requiredText(id, "claim.source_ref"));
    if (!source) throw new Error(`Claim ${claim.claim_id} references unknown source ${id}`);
    return source;
  });
}

export async function verifyAshareContentApproval({ approvalPath, frozenContentPath }) {
  const absoluteApproval = await regularFile(approvalPath, "Content approval");
  const absoluteContent = await regularFile(frozenContentPath, "Frozen content");
  const approval = JSON.parse(await readFile(absoluteApproval, "utf8"));
  if (approval?.schema_version !== 2 || approval?.skill_id !== "find-a-share-comps") {
    throw new Error("Content approval schema or skill_id is invalid");
  }
  const contentHash = await sha256File(absoluteContent);
  if (path.resolve(approval.frozen_content?.path ?? "") !== absoluteContent) {
    throw new Error("Content approval path does not match frozen content");
  }
  if (approval.frozen_content?.sha256 !== contentHash) {
    throw new Error("Content approval hash does not match frozen content");
  }
  const contentTables = parseMarkdownTables(await readFile(absoluteContent, "utf8"));

  if (!Array.isArray(approval.sources) || approval.sources.length === 0) throw new Error("sources must not be empty");
  const sourceById = new Map();
  const urls = new Set();
  for (const source of approval.sources) {
    const sourceId = requiredText(source.source_id, "source_id");
    if (sourceById.has(sourceId)) throw new Error(`Duplicate source_id: ${sourceId}`);
    const normalized = normalizeUrl(source.url);
    if (urls.has(normalized)) throw new Error(`Duplicate normalized source URL: ${normalized}`);
    urls.add(normalized);
    if (source.opened !== true) throw new Error(`Source ${sourceId} was not opened`);
    requiredText(source.source_type, `source ${sourceId} source_type`);
    requiredText(source.locator, `source ${sourceId} locator`);
    sourceById.set(sourceId, source);
  }

  if (!Array.isArray(approval.claims) || approval.claims.length === 0) throw new Error("claims must not be empty");
  const claimById = new Map();
  const valueByKey = new Map();
  let contextClaimCount = 0;
  let excludedClaimCount = 0;
  for (const claim of approval.claims) {
    const claimId = requiredText(claim.claim_id, "claim_id");
    if (claimById.has(claimId)) throw new Error(`Duplicate claim_id: ${claimId}`);
    const key = claimKey(claim);
    const value = JSON.stringify(claim.value ?? claim.statement ?? null);
    const status = requiredText(claim.status, `claim ${claimId} status`);
    if (!CLAIM_STATUSES.has(status)) {
      throw new Error(`Claim ${claimId} has invalid status`);
    }
    const disposition = requiredText(claim.disposition, `claim ${claimId} disposition`);
    if (!CLAIM_DISPOSITIONS.has(disposition)) {
      throw new Error(`Claim ${claimId} has invalid disposition`);
    }
    if (status === "unverified" && disposition !== "excluded") {
      throw new Error(`Unverified claim ${claimId} must be excluded from delivery`);
    }
    if (status === "inference" && disposition === "confirmed") {
      throw new Error(`Inference claim ${claimId} cannot be presented as confirmed`);
    }
    if (disposition === "confirmed" && status !== "verified") {
      throw new Error(`Confirmed claim ${claimId} is not verified`);
    }
    if (claim.kind === "financial" && status !== "verified" && disposition !== "excluded") {
      throw new Error(`Unverified financial claim ${claimId} must be excluded from delivery`);
    }
    if (disposition !== "excluded") {
      if (valueByKey.has(key) && valueByKey.get(key) !== value) {
        throw new Error(`Conflicting values for delivered fact key: ${key}`);
      }
      valueByKey.set(key, value);
    }
    const sources = status === "unverified" ? [] : referencedSources(claim, sourceById);
    if (disposition === "confirmed" && !sources.some((source) => PRIMARY_TYPES.has(source.source_type))) {
      throw new Error(`Confirmed claim ${claimId} lacks a primary source`);
    }
    if (claim.kind === "financial" && disposition === "confirmed" && !sources.some((source) => FINANCIAL_TYPES.has(source.source_type))) {
      throw new Error(`Financial claim ${claimId} lacks annual-report/regulatory evidence`);
    }
    if (disposition === "context") contextClaimCount += 1;
    if (disposition === "excluded") excludedClaimCount += 1;
    claimById.set(claimId, claim);
  }

  if (!Array.isArray(approval.peer_decisions) || approval.peer_decisions.length === 0) {
    throw new Error("peer_decisions must not be empty");
  }
  let primaryPeerCount = 0;
  for (const peer of approval.peer_decisions) {
    requiredText(peer.entity, "peer.entity");
    const decision = requiredText(peer.decision, "peer.decision");
    if (!new Set(["primary", "adjacent", "excluded"]).has(decision)) throw new Error(`Invalid peer decision: ${decision}`);
    if (decision === "primary") {
      primaryPeerCount += 1;
      if (!Array.isArray(peer.overlap_claim_ids) || peer.overlap_claim_ids.length === 0) {
        throw new Error(`Primary peer ${peer.entity} lacks overlap claims`);
      }
      for (const claimId of peer.overlap_claim_ids) {
        const claim = claimById.get(claimId);
        if (!claim || claim.status !== "verified" || claim.disposition !== "confirmed") {
          throw new Error(`Primary peer ${peer.entity} has an overlap claim that is not confirmed: ${claimId}`);
        }
      }
    }
  }
  if (primaryPeerCount > 5) throw new Error("Primary peer count must not exceed five");
  const deliveryStatus = primaryPeerCount >= 3
    ? "verified_complete"
    : primaryPeerCount > 0
      ? "verified_partial"
      : "evidence_gap";
  return {
    status: "content_approved",
    delivery_status: deliveryStatus,
    approval_path: absoluteApproval,
    approval_sha256: await sha256File(absoluteApproval),
    content_path: absoluteContent,
    content_sha256: contentHash,
    source_count: sourceById.size,
    claim_count: claimById.size,
    primary_peer_count: primaryPeerCount,
    context_claim_count: contextClaimCount,
    excluded_claim_count: excludedClaimCount,
    table_count: contentTables.length,
    table_cell_count: contentTables.reduce(
      (sum, table) => sum + table.reduce((rows, row) => rows + row.length, 0),
      0,
    ),
  };
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] == null) throw new Error("Usage: --approval PATH --content PATH");
    values[argv[index].slice(2)] = argv[index + 1];
  }
  return values;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const values = parseArgs(process.argv.slice(2));
  verifyAshareContentApproval({ approvalPath: values.approval, frozenContentPath: values.content })
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
