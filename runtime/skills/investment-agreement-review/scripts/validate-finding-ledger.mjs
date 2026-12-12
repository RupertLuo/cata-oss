#!/usr/bin/env node

// Boundary: Deterministic v1.3 finding-ledger gate for investment-agreement-review; validates provenance, source coverage, counterevidence, and approved action constraints without making legal or commercial judgments.
// Safety: fail-closed validation never modifies source agreements or customer deliverables.

import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { writePrivateJsonAtomic } from "./safe-fs.mjs";

export const FINDING_LEDGER_SCHEMA_VERSION = 2;
export const REVIEW_LAYERS = Object.freeze([
  "transaction_structure",
  "document_system",
  "clause_text",
]);
export const REQUIRED_REVIEW_CATEGORIES = Object.freeze([
  "file_version_and_scope",
  "parties_and_transaction_scope",
  "economics_and_cap_table",
  "payment_closing_and_conditions",
  "governance_and_control",
  "performance_adjustment_and_formulas",
  "transfer_exit_and_future_acquisition",
  "representations_warranties_and_covenants",
  "indemnity_default_and_remedies",
  "confidentiality_and_information_remedies",
  "termination_dispute_and_boilerplate",
  "attachments_placeholders_comments_and_revisions",
  "cross_file_conflicts",
  "arithmetic_tax_basis_and_cross_references",
  "law_regulation_and_human_review",
]);
export const REQUIRED_CONFIDENTIALITY_CHECKS = Object.freeze([
  "obligation_scope_and_parties",
  "exceptions_and_compelled_disclosure",
  "survival_and_duration",
  "damages_indemnity_and_caps",
  "injunction_or_preservation",
  "return_or_destruction",
  "breach_consequences_and_symmetry",
]);
export const TRANSACTION_ROUTES = Object.freeze([
  "investment",
  "capital_increase",
  "equity_transfer",
  "shareholders",
  "supplemental",
  "valuation_adjustment_repurchase",
]);
export const CONCLUSION_TYPES = Object.freeze([
  "confirmed_text_error",
  "drafting_defect",
  "cross_file_conflict",
  "risk_gap",
  "confirmed_absence",
  "qualified_absence",
  "legal_interpretation",
  "commercial_choice",
  "structural_risk",
]);
export const EVIDENCE_STRENGTHS = Object.freeze([
  "confirmed",
  "conflict",
  "unverified",
  "qualified_absence",
]);
export const ACTION_TYPES = Object.freeze(["report_only", "comment", "tracked_edit"]);

const QUALIFIED_PATTERN = /无法(?:确认|证明|判断|闭合)|尚不能(?:确认|证明|判断)|待(?:确认|核实|补充|查明)|现有材料(?:不足|无法)|材料(?:不足|未提供)|在(?:已审|当前可检索)范围内(?:未见|未发现|未定位到)/u;
const ABSOLUTE_ABSENCE_PATTERN = /(?:没有|并无|不存在|未约定|未规定|未写明|未提及|不包含|缺失|毫无)/u;
const PLACEHOLDER_PATTERN = /【[^】\r\n]{0,120}】|\[\[[^\]\r\n]{1,120}\]\]|<TODO>|\b(?:TODO|TBD|XXXX+)\b/iu;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const FINDING_ID_PATTERN = /^P([012])-\d{3,}$/u;
const DOCUMENT_PARAGRAPH_LOCATOR = /^word\/document\.xml#p\d+$/u;
const MATERIAL_ECONOMIC_COMMENT_PATTERN = /(?:\d+(?:\.\d+)?\s*(?:亿元|万元|元|%|％)|价格|价款|估值|分红|回购|赎回|收购|奖励|补偿|赔偿|违约金|对赌|现金|口头|默契|side\s*letter)/iu;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function literalHitCount(text, query) {
  if (!nonEmpty(query)) return 0;
  const haystack = text.toLocaleLowerCase("zh-CN");
  const needle = query.trim().toLocaleLowerCase("zh-CN");
  let count = 0;
  let offset = 0;
  while (true) {
    const index = haystack.indexOf(needle, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + Math.max(1, needle.length);
  }
}

async function regularFile(filePath, label) {
  const absolute = path.resolve(filePath);
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  }
  const bytes = await readFile(absolute);
  return { path: absolute, bytes, sha256: sha256(bytes) };
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function exactKeySet(records, key, expected, label, errors) {
  const actual = new Set();
  for (const record of array(records)) {
    const value = record?.[key];
    addError(errors, nonEmpty(value), `${label} has no ${key}`);
    if (!value) continue;
    addError(errors, !actual.has(value), `Duplicate ${label}: ${value}`);
    actual.add(value);
    addError(errors, expected.has(value), `Unknown ${label}: ${value}`);
  }
  for (const value of expected) addError(errors, actual.has(value), `Missing ${label}: ${value}`);
  return actual;
}

function validateDate(value, label, errors) {
  addError(errors, DATE_PATTERN.test(value ?? ""), `${label} must use YYYY-MM-DD`);
  if (!DATE_PATTERN.test(value ?? "")) return;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  addError(errors, Number.isFinite(timestamp), `${label} is not a real date`);
  addError(errors, timestamp <= Date.now(), `${label} cannot be in the future`);
}

function locatorContains(locatedById, sourceId, locator, quote) {
  if (!nonEmpty(locator) || !nonEmpty(quote)) return false;
  return (locatedById.get(sourceId)?.get(locator) ?? "").includes(quote.trim());
}

function evidenceQuoteLongEnough(item) {
  if (!nonEmpty(item?.quote)) return false;
  const length = item.quote.trim().length;
  return length >= 4 || (/^word\/comments\.xml#comment\[[^\]]+\]$/u.test(item?.locator ?? "") && length >= 2);
}

function validateStructuralChecks({ item, findingId, componentId, sourceById, locatedRecordsById, errors }) {
  for (const check of array(item?.structural_checks)) {
    const sourceId = check?.source_id ?? item?.source_id;
    const source = sourceById.get(sourceId);
    addError(errors, Boolean(source), `Unknown structural-evidence source: ${findingId}:${componentId}`);
    addError(errors, check?.source_sha256 === source?.sha256, `Structural-evidence source hash mismatch: ${findingId}:${componentId}`);
    addError(errors, check?.assertion === "empty_table_cell", `Structural-evidence assertion is invalid: ${findingId}:${componentId}`);
    addError(errors, nonEmpty(check?.locator), `Structural-evidence locator is missing: ${findingId}:${componentId}`);
    const records = locatedRecordsById.get(sourceId)?.get(check?.locator) ?? [];
    addError(errors, records.some((record) => record.channel === "table_cell" && record.empty === true && record.text === ""), `Structural evidence is not an empty table cell: ${findingId}:${componentId}:${check?.locator ?? "<missing>"}`);
  }
}

function validateEvidence({ evidence, findingId, componentId, sourceById, corpusById, locatedById, locatedRecordsById, errors }) {
  addError(errors, array(evidence).length > 0, `Fact component lacks source evidence: ${findingId}:${componentId}`);
  for (const item of array(evidence)) {
    const source = sourceById.get(item?.source_id);
    addError(errors, Boolean(source), `Unknown evidence source: ${findingId}:${item?.source_id ?? "<missing>"}`);
    addError(errors, item?.source_sha256 === source?.sha256, `Evidence source hash mismatch: ${findingId}:${item?.source_id ?? "<missing>"}`);
    addError(errors, nonEmpty(item?.locator), `Evidence locator is missing: ${findingId}:${componentId}`);
    addError(errors, evidenceQuoteLongEnough(item), `Evidence quote is too short: ${findingId}:${componentId}`);
    if (nonEmpty(item?.quote) && source) {
      addError(errors, (corpusById.get(item.source_id) ?? "").includes(item.quote.trim()), `Evidence quote cannot be found: ${findingId}:${componentId}`);
      addError(errors, locatorContains(locatedById, item.source_id, item.locator, item.quote), `Evidence quote is not present at its locator: ${findingId}:${componentId}`);
    }
    validateStructuralChecks({ item, findingId, componentId, sourceById, locatedRecordsById, errors });
  }
}

function validateDispositionSet({ records, expectedKeys, label, findingIds, errors }) {
  exactKeySet(records, "key", expectedKeys, label, errors);
  for (const record of array(records)) {
    addError(errors, ["issue", "accepted", "rejected", "resolved", "deferred"].includes(record?.disposition), `Invalid ${label} disposition: ${record?.key ?? "<missing>"}`);
    addError(errors, nonEmpty(record?.reason), `${label} disposition lacks reason: ${record?.key ?? "<missing>"}`);
    for (const findingId of array(record?.finding_ids)) {
      addError(errors, findingIds.has(findingId), `${label} disposition references unknown finding: ${record?.key ?? "<missing>"}:${findingId}`);
    }
    if (record?.disposition === "issue") {
      addError(errors, array(record?.finding_ids).length > 0, `${label} issue disposition lacks finding: ${record?.key ?? "<missing>"}`);
    }
  }
}

function validateCounterevidence({ finding, sourceById, corpusById, locatedById, errors }) {
  const counter = finding.counterevidence;
  const findingId = finding.finding_id;
  addError(errors, ["checked_no_conflict", "found", "not_applicable"].includes(counter?.status), `Counterevidence status is invalid: ${findingId}`);
  const originalQueries = [...new Set(array(counter?.original_queries).filter(nonEmpty).map((item) => item.trim()))];
  const synonymQueries = [...new Set(array(counter?.synonym_queries).filter(nonEmpty).map((item) => item.trim()))];
  const absenceConclusion = ["confirmed_absence", "qualified_absence"].includes(finding.conclusion_type);
  if (["P0", "P1"].includes(finding.priority) || ["confirmed_absence", "qualified_absence"].includes(finding.conclusion_type)) {
    addError(errors, originalQueries.length > 0, `Counterevidence original search is missing: ${findingId}`);
    addError(errors, synonymQueries.length > 0, `Counterevidence synonym search is missing: ${findingId}`);
    addError(errors, new Set([...originalQueries, ...synonymQueries]).size >= 2, `Counterevidence searches are not distinct: ${findingId}`);
  }
  if (counter?.status === "not_applicable") {
    addError(errors, nonEmpty(counter?.reason), `Counterevidence not-applicable reason is missing: ${findingId}`);
  }
  const defaultScope = array(finding.source_refs).map((item) => item.source_id);
  const scope = array(counter?.scope_source_ids).length > 0 ? array(counter.scope_source_ids) : defaultScope;
  const scopeSet = new Set(scope);
  addError(errors, scopeSet.size === scope.length, `Counterevidence scope contains duplicate sources: ${findingId}`);
  for (const sourceId of scopeSet) addError(errors, sourceById.has(sourceId), `Counterevidence scope contains unknown source: ${findingId}:${sourceId}`);
  if (absenceConclusion) {
    addError(errors, scopeSet.size === sourceById.size && [...sourceById.keys()].every((sourceId) => scopeSet.has(sourceId)), `Absence conclusion does not search the full source set: ${findingId}`);
  }
  const actualLiteralHits = [];
  for (const sourceId of scopeSet) {
    for (const query of [...originalQueries, ...synonymQueries]) {
      const count = literalHitCount(corpusById.get(sourceId) ?? "", query);
      if (count > 0) actualLiteralHits.push({ source_id: sourceId, query, count });
    }
  }
  const matches = array(counter?.matches);
  if (counter?.status === "found") addError(errors, matches.length > 0, `Counterevidence marked found without matches: ${findingId}`);
  if (counter?.status === "checked_no_conflict") {
    addError(errors, matches.length === 0, `Counterevidence marked clear but contains matches: ${findingId}`);
    addError(errors, actualLiteralHits.length === 0, `Counterevidence search has source hits but is marked clear: ${findingId}`);
  }
  if (actualLiteralHits.length > 0) {
    addError(errors, counter?.status === "found", `Counterevidence search hits were not classified as found: ${findingId}`);
    addError(errors, matches.length > 0, `Counterevidence search hits were not recorded: ${findingId}`);
  }
  for (const match of matches) {
    const source = sourceById.get(match?.source_id);
    addError(errors, Boolean(source), `Unknown counterevidence source: ${findingId}:${match?.source_id ?? "<missing>"}`);
    addError(errors, match?.source_sha256 === source?.sha256, `Counterevidence source hash mismatch: ${findingId}:${match?.source_id ?? "<missing>"}`);
    addError(errors, nonEmpty(match?.locator), `Counterevidence locator is missing: ${findingId}`);
    addError(errors, nonEmpty(match?.quote) && (corpusById.get(match?.source_id) ?? "").includes(match.quote.trim()), `Counterevidence quote cannot be found: ${findingId}`);
    if (source && nonEmpty(match?.quote)) addError(errors, locatorContains(locatedById, match.source_id, match.locator, match.quote), `Counterevidence quote is not present at its locator: ${findingId}`);
  }
  if (finding.conclusion_type === "confirmed_absence") {
    addError(errors, counter?.status === "checked_no_conflict" && matches.length === 0 && actualLiteralHits.length === 0, `Confirmed absence has related source matches: ${findingId}`);
  }
  if (["unverified", "qualified_absence"].includes(finding.evidence_strength) || finding.conclusion_type === "qualified_absence") {
    addError(errors, QUALIFIED_PATTERN.test(finding.claim ?? ""), `Qualified or unverified claim lacks limiting language: ${findingId}`);
    addError(errors, !ABSOLUTE_ABSENCE_PATTERN.test(finding.claim ?? ""), `Qualified or unverified claim is written as absolute: ${findingId}`);
  }
}

function validateLegalAuthority(finding, errors) {
  const authority = finding.legal_authority;
  const findingId = finding.finding_id;
  addError(errors, ["not_required", "to_verify", "verified"].includes(authority?.status), `Legal-authority status is invalid: ${findingId}`);
  if (authority?.status === "not_required") addError(errors, nonEmpty(authority?.reason), `Legal-authority not-required reason is missing: ${findingId}`);
  if (authority?.status === "to_verify") {
    addError(errors, nonEmpty(authority?.reason), `Legal-authority verification reason is missing: ${findingId}`);
    addError(errors, finding.human_review?.required === true, `Unverified legal authority requires human review: ${findingId}`);
  }
  const officialSources = array(authority?.official_sources);
  if (authority?.status === "verified" || finding.conclusion_type === "legal_interpretation") {
    addError(errors, authority?.status === "verified", `Legal interpretation is not verified against an official source: ${findingId}`);
    addError(errors, officialSources.length > 0, `Verified legal authority has no official source: ${findingId}`);
  }
  for (const source of officialSources) {
    addError(errors, nonEmpty(source?.authority), `Official-source authority is missing: ${findingId}`);
    addError(errors, nonEmpty(source?.title), `Official-source title is missing: ${findingId}`);
    addError(errors, /^https:\/\//u.test(source?.url ?? ""), `Official-source URL must use HTTPS: ${findingId}`);
    addError(errors, ["effective", "amended", "repealed", "draft", "unknown"].includes(source?.effectiveness_status), `Official-source effectiveness status is invalid: ${findingId}`);
    validateDate(source?.checked_on, `Official-source checked_on for ${findingId}`, errors);
  }
}

function validateAction(finding, sourceById, corpusById, locatedById, errors) {
  const action = finding.action;
  const findingId = finding.finding_id;
  addError(errors, ACTION_TYPES.includes(action?.type), `Action type is invalid: ${findingId}`);
  addError(errors, nonEmpty(action?.rationale), `Action rationale is missing: ${findingId}`);
  const target = action?.target;
  if (["comment", "tracked_edit"].includes(action?.type)) {
    const source = sourceById.get(target?.source_id);
    addError(errors, Boolean(source), `Action target source is invalid: ${findingId}`);
    addError(errors, target?.source_sha256 === source?.sha256, `Action target source hash mismatch: ${findingId}`);
    addError(errors, nonEmpty(target?.locator), `Action target locator is missing: ${findingId}`);
    addError(errors, DOCUMENT_PARAGRAPH_LOCATOR.test(target?.locator ?? ""), `Action target OOXML paragraph locator is invalid: ${findingId}`);
    addError(errors, nonEmpty(target?.anchor_quote) && (source ? true : false), `Action target anchor quote is missing: ${findingId}`);
    if (source && nonEmpty(target?.anchor_quote)) {
      addError(errors, target.anchor_quote.trim().length >= 4, `Action target anchor quote is too short: ${findingId}`);
      addError(errors, (corpusById.get(target.source_id) ?? "").includes(target.anchor_quote.trim()), `Action target anchor quote cannot be found: ${findingId}`);
      addError(errors, locatorContains(locatedById, target.source_id, target.locator, target.anchor_quote), `Action target anchor quote is not present at its locator: ${findingId}`);
    }
    addError(errors, nonEmpty(action?.comment_text), `Writable action comment text is missing: ${findingId}`);
  }
  if (action?.type === "tracked_edit") {
    addError(errors, ["confirmed_text_error", "drafting_defect"].includes(finding.conclusion_type), `Tracked edit is forbidden for conclusion type ${finding.conclusion_type}: ${findingId}`);
    addError(errors, finding.evidence_strength === "confirmed", `Tracked edit requires confirmed evidence: ${findingId}`);
    addError(errors, nonEmpty(target?.find_text), `Tracked-edit find text is missing: ${findingId}`);
    addError(errors, nonEmpty(target?.replace_text), `Tracked-edit replacement text is missing: ${findingId}`);
    addError(errors, target?.expected_matches === 1, `Tracked edit must require exactly one match: ${findingId}`);
    addError(errors, !PLACEHOLDER_PATTERN.test(target?.find_text ?? "") && !PLACEHOLDER_PATTERN.test(target?.replace_text ?? ""), `Tracked edit contains an unresolved placeholder: ${findingId}`);
  }
}

function validateHumanReview(finding, errors) {
  const review = finding.human_review;
  const findingId = finding.finding_id;
  addError(errors, typeof review?.required === "boolean", `Human-review required flag is missing: ${findingId}`);
  addError(errors, ["pending", "completed", "not_required"].includes(review?.status), `Human-review status is invalid: ${findingId}`);
  if (["P0", "P1"].includes(finding.priority)) {
    addError(errors, review?.required === true, `P0/P1 finding must require human review: ${findingId}`);
  }
  if (review?.required === true) {
    addError(errors, nonEmpty(review?.role), `Human-review role is missing: ${findingId}`);
    addError(errors, nonEmpty(review?.reason), `Human-review reason is missing: ${findingId}`);
    addError(errors, nonEmpty(review?.required_by), `Human-review deadline stage is missing: ${findingId}`);
    addError(errors, ["pending", "completed"].includes(review?.status), `Required human review has invalid status: ${findingId}`);
  } else {
    addError(errors, review?.status === "not_required", `Non-required human review must use not_required status: ${findingId}`);
    addError(errors, nonEmpty(review?.reason), `Human-review not-required reason is missing: ${findingId}`);
  }
  if (review?.status === "completed") {
    addError(errors, nonEmpty(review?.completed_by), `Completed human review lacks reviewer identity: ${findingId}`);
    validateDate(review?.completed_on, `Human-review completed_on for ${findingId}`, errors);
  }
}

export async function validateFindingLedger({ inspectionPath, ledgerPath, outputPath }) {
  const [inspectionFile, ledgerFile] = await Promise.all([
    regularFile(inspectionPath, "Source inspection"),
    regularFile(ledgerPath, "Finding ledger"),
  ]);
  const inspection = parseJson(inspectionFile.bytes, "Source inspection");
  const ledger = parseJson(ledgerFile.bytes, "Finding ledger");
  const errors = [];
  const warnings = [];
  addError(errors, inspection?.schema_version === 1 && inspection?.type === "investment-agreement-review-source-inspection", "Source inspection schema or type is invalid");
  addError(errors, ledger?.schema_version === FINDING_LEDGER_SCHEMA_VERSION, "Finding ledger schema_version must be 2");
  addError(errors, ledger?.type === "investment-agreement-review-finding-ledger", "Finding ledger type is invalid");
  addError(errors, ledger?.source_inspection_sha256 === inspectionFile.sha256, "Finding ledger is not bound to this source inspection");
  addError(errors, nonEmpty(ledger?.review_context?.perspective), "Review perspective is required");
  addError(errors, nonEmpty(ledger?.review_context?.applicable_law), "Applicable-law statement is required");

  const routes = array(ledger?.review_context?.transaction_routes);
  addError(errors, routes.length > 0, "At least one transaction route is required");
  const routeTypes = new Set();
  for (const route of routes) {
    addError(errors, TRANSACTION_ROUTES.includes(route?.type), `Transaction route is invalid: ${route?.type ?? "<missing>"}`);
    addError(errors, !routeTypes.has(route?.type), `Duplicate transaction route: ${route?.type ?? "<missing>"}`);
    routeTypes.add(route?.type);
    addError(errors, nonEmpty(route?.reason), `Transaction route lacks reason: ${route?.type ?? "<missing>"}`);
  }

  const layers = new Map(array(ledger?.review_layers).map((item) => [item?.layer, item]));
  addError(errors, layers.size === array(ledger?.review_layers).length, "Review layers contain missing or duplicate entries");
  addError(errors, layers.size === REVIEW_LAYERS.length, "Review-layer set is not exact");
  for (const layer of REVIEW_LAYERS) {
    const entry = layers.get(layer);
    addError(errors, ["reviewed", "blocked", "not_applicable"].includes(entry?.status), `Review layer is missing: ${layer}`);
    if (entry?.status !== "reviewed") addError(errors, nonEmpty(entry?.reason), `Review-layer reason is required: ${layer}`);
  }

  const coverage = new Map(array(ledger?.coverage).map((item) => [item?.category, item]));
  addError(errors, coverage.size === array(ledger?.coverage).length, "Review coverage contains missing or duplicate categories");
  addError(errors, coverage.size === REQUIRED_REVIEW_CATEGORIES.length, "Review-coverage category set is not exact");
  for (const category of REQUIRED_REVIEW_CATEGORIES) {
    const entry = coverage.get(category);
    addError(errors, ["reviewed", "blocked", "not_applicable"].includes(entry?.status), `Review-coverage category is missing: ${category}`);
    if (entry?.status !== "reviewed") addError(errors, nonEmpty(entry?.reason), `Review-coverage reason is required: ${category}`);
    addError(errors, entry?.status !== "blocked", `Formal review coverage is blocked: ${category}`);
  }
  const confidentiality = coverage.get("confidentiality_and_information_remedies");
  if (confidentiality?.status === "reviewed") {
    const checks = new Map(array(confidentiality?.checks).map((item) => [item?.key, item]));
    addError(errors, checks.size === array(confidentiality?.checks).length, "Confidentiality checks contain missing or duplicate keys");
    addError(errors, checks.size === REQUIRED_CONFIDENTIALITY_CHECKS.length, "Confidentiality-check set is not exact");
    for (const key of REQUIRED_CONFIDENTIALITY_CHECKS) {
      const check = checks.get(key);
      addError(errors, ["reviewed", "not_applicable"].includes(check?.status), `Confidentiality check is missing: ${key}`);
      if (check?.status !== "reviewed") addError(errors, nonEmpty(check?.reason), `Confidentiality-check reason is required: ${key}`);
    }
  }

  const sourceById = new Map(array(inspection?.sources).map((source) => [source?.source_id, source]));
  addError(errors, sourceById.size > 0 && sourceById.size === array(inspection?.sources).length, "Source inspection contains missing or duplicate sources");
  addError(errors, inspection?.source_count === sourceById.size, "Source inspection count does not match its source set");
  const inputById = new Map(array(ledger?.inputs).map((input) => [input?.source_id, input]));
  addError(errors, inputById.size === array(ledger?.inputs).length, "Ledger inputs contain missing or duplicate sources");
  addError(errors, inputById.size === sourceById.size, "Ledger input set differs from source inspection");
  const corpusById = new Map();
  const locatedById = new Map();
  const locatedRecordsById = new Map();
  for (const [sourceId, source] of sourceById) {
    const current = await regularFile(source.path, `Source ${sourceId}`);
    addError(errors, current.sha256 === source.sha256, `Source changed after inspection: ${sourceId}`);
    const input = inputById.get(sourceId);
    addError(errors, input?.sha256 === source.sha256, `Ledger input hash mismatch: ${sourceId}`);
    addError(errors, ["draft", "signed", "frozen_copy", "unknown"].includes(input?.control_version_status), `Control-version status is invalid: ${sourceId}`);
    addError(errors, nonEmpty(input?.review_view), `Review view is missing: ${sourceId}`);
    addError(errors, ["not_required", "complete", "blocked"].includes(input?.ocr_status), `OCR status is invalid: ${sourceId}`);
    if (input?.ocr_status === "blocked") addError(errors, false, `OCR coverage is blocked: ${sourceId}`);
    addError(errors, ["reviewed", "not_present", "blocked"].includes(input?.embedded_objects_status), `Embedded-object status is invalid: ${sourceId}`);
    if ((source.coverage?.embedded_objects ?? 0) > 0) {
      addError(errors, input?.embedded_objects_status === "reviewed", `Embedded objects are not reviewed: ${sourceId}`);
      addError(errors, nonEmpty(input?.embedded_objects_reason), `Embedded-object disposition lacks detail: ${sourceId}`);
    }
    if (input?.embedded_objects_status === "blocked") addError(errors, false, `Embedded-object coverage is blocked: ${sourceId}`);
    const texts = [];
    for (const role of ["visible_text", "deleted_text", "comments_text"]) {
      const artifact = source.artifacts?.[role];
      const artifactFile = await regularFile(artifact?.path ?? "", `${role} artifact for ${sourceId}`);
      addError(errors, artifactFile.sha256 === artifact?.sha256, `${role} artifact is stale: ${sourceId}`);
      texts.push(artifactFile.bytes.toString("utf8"));
    }
    corpusById.set(sourceId, texts.join("\n"));
    const locatedArtifact = source.artifacts?.located_records;
    const locatedFile = await regularFile(locatedArtifact?.path ?? "", `located_records artifact for ${sourceId}`);
    addError(errors, locatedFile.sha256 === locatedArtifact?.sha256, `located_records artifact is stale: ${sourceId}`);
    const locatorMap = new Map();
    const locatorRecords = new Map();
    for (const [lineIndex, line] of locatedFile.bytes.toString("utf8").split(/\r?\n/u).entries()) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        addError(errors, false, `located_records artifact has invalid JSON at line ${lineIndex + 1}: ${sourceId}`);
        continue;
      }
      addError(errors, nonEmpty(record?.locator), `located_records entry lacks locator: ${sourceId}:${lineIndex + 1}`);
      addError(errors, typeof record?.text === "string", `located_records entry lacks text: ${sourceId}:${lineIndex + 1}`);
      addError(errors, record?.channel !== "table_cell" || record.empty === (record.text.trim().length === 0), `located_records table-cell empty flag is inconsistent: ${sourceId}:${lineIndex + 1}`);
      if (!nonEmpty(record?.locator) || typeof record?.text !== "string") continue;
      locatorMap.set(record.locator, `${locatorMap.get(record.locator) ?? ""}\n${record.text}`);
      const records = locatorRecords.get(record.locator) ?? [];
      records.push(record);
      locatorRecords.set(record.locator, records);
    }
    addError(errors, locatorMap.size > 0, `located_records artifact is empty: ${sourceId}`);
    addError(errors, locatedArtifact?.records === [...locatedFile.bytes.toString("utf8").split(/\r?\n/u)].filter((line) => line.trim()).length, `located_records count mismatch: ${sourceId}`);
    locatedById.set(sourceId, locatorMap);
    locatedRecordsById.set(sourceId, locatorRecords);
  }

  const findingById = new Map();
  for (const finding of array(ledger?.findings)) {
    const findingId = finding?.finding_id;
    addError(errors, FINDING_ID_PATTERN.test(findingId ?? ""), `Finding id is invalid: ${findingId ?? "<missing>"}`);
    addError(errors, !findingById.has(findingId), `Duplicate finding id: ${findingId ?? "<missing>"}`);
    if (findingId) findingById.set(findingId, finding);
  }
  const findingIds = new Set(findingById.keys());
  for (const entry of coverage.values()) {
    for (const findingId of array(entry?.finding_ids)) {
      addError(errors, findingIds.has(findingId), `Review coverage references unknown finding: ${entry.category}:${findingId}`);
    }
  }
  for (const [findingId, finding] of findingById) {
    const idMatch = findingId.match(FINDING_ID_PATTERN);
    addError(errors, finding.priority === `P${idMatch?.[1] ?? "?"}`, `Finding priority does not match id: ${findingId}`);
    addError(errors, CONCLUSION_TYPES.includes(finding.conclusion_type), `Conclusion type is invalid: ${findingId}`);
    addError(errors, EVIDENCE_STRENGTHS.includes(finding.evidence_strength), `Evidence strength is invalid: ${findingId}`);
    for (const field of ["claim", "risk", "consequence", "recommendation"]) {
      addError(errors, nonEmpty(finding?.[field]), `Finding ${field} is missing: ${findingId}`);
    }
    const sourceRefs = array(finding.source_refs);
    addError(errors, sourceRefs.length > 0, `Finding has no source references: ${findingId}`);
    const sourceRefIds = new Set();
    for (const ref of sourceRefs) {
      const source = sourceById.get(ref?.source_id);
      addError(errors, Boolean(source), `Finding references unknown source: ${findingId}:${ref?.source_id ?? "<missing>"}`);
      addError(errors, !sourceRefIds.has(ref?.source_id), `Finding has duplicate source reference: ${findingId}:${ref?.source_id ?? "<missing>"}`);
      sourceRefIds.add(ref?.source_id);
      addError(errors, ref?.sha256 === source?.sha256, `Finding source hash mismatch: ${findingId}:${ref?.source_id ?? "<missing>"}`);
    }
    const location = finding.primary_location;
    const locationSource = sourceById.get(location?.source_id);
    addError(errors, Boolean(locationSource), `Primary location source is invalid: ${findingId}`);
    addError(errors, location?.source_sha256 === locationSource?.sha256, `Primary location source hash mismatch: ${findingId}`);
    addError(errors, nonEmpty(location?.locator), `Primary location locator is missing: ${findingId}`);
    addError(errors, nonEmpty(location?.quote) && location.quote.trim().length >= 4, `Primary location quote is too short: ${findingId}`);
    if (locationSource && nonEmpty(location?.quote)) {
      addError(errors, (corpusById.get(location.source_id) ?? "").includes(location.quote.trim()), `Primary location quote cannot be found: ${findingId}`);
      addError(errors, locatorContains(locatedById, location.source_id, location.locator, location.quote), `Primary location quote is not present at its locator: ${findingId}`);
    }
    addError(errors, sourceRefIds.has(location?.source_id), `Primary location is absent from source_refs: ${findingId}`);

    const components = array(finding.fact_components);
    addError(errors, components.length > 0, `Finding lacks fact components: ${findingId}`);
    if (finding.conclusion_type === "cross_file_conflict" || finding.evidence_strength === "conflict") {
      addError(errors, components.length >= 2, `Conflict finding requires at least two fact components: ${findingId}`);
    }
    const componentIds = new Set();
    const componentSources = new Set();
    for (const component of components) {
      const componentId = component?.component_id;
      addError(errors, nonEmpty(componentId) && !componentIds.has(componentId), `Fact-component id is missing or duplicate: ${findingId}:${componentId ?? "<missing>"}`);
      if (componentId) componentIds.add(componentId);
      addError(errors, nonEmpty(component?.claim), `Fact-component claim is missing: ${findingId}:${componentId ?? "<missing>"}`);
      addError(errors, EVIDENCE_STRENGTHS.includes(component?.evidence_strength), `Fact-component evidence strength is invalid: ${findingId}:${componentId ?? "<missing>"}`);
      for (const item of array(component?.source_evidence)) componentSources.add(item?.source_id);
      validateEvidence({ evidence: component?.source_evidence, findingId, componentId: componentId ?? "<missing>", sourceById, corpusById, locatedById, locatedRecordsById, errors });
    }
    if (finding.conclusion_type === "cross_file_conflict") {
      addError(errors, componentSources.size >= 2, `Cross-file conflict does not span two sources: ${findingId}`);
      addError(errors, array(finding.cross_file_links).length > 0, `Cross-file conflict lacks linked finding: ${findingId}`);
    }
    validateCounterevidence({ finding, sourceById, corpusById, locatedById, errors });
    validateLegalAuthority(finding, errors);
    validateAction(finding, sourceById, corpusById, locatedById, errors);
    validateHumanReview(finding, errors);
    addError(errors, ["pending", "approved", "rejected"].includes(finding.approval?.status), `Finding approval status is invalid: ${findingId}`);
    addError(errors, nonEmpty(finding.approval?.basis), `Finding approval basis is missing: ${findingId}`);
  }

  for (const [findingId, finding] of findingById) {
    const linkedIds = new Set();
    for (const link of array(finding.cross_file_links)) {
      addError(errors, nonEmpty(link?.finding_id), `Cross-file link id is missing: ${findingId}`);
      addError(errors, !linkedIds.has(link?.finding_id), `Duplicate cross-file link: ${findingId}:${link?.finding_id ?? "<missing>"}`);
      linkedIds.add(link?.finding_id);
      addError(errors, link?.finding_id !== findingId, `Finding links to itself: ${findingId}`);
      const linked = findingById.get(link?.finding_id);
      addError(errors, Boolean(linked), `Cross-file link references unknown finding: ${findingId}:${link?.finding_id ?? "<missing>"}`);
      addError(errors, nonEmpty(link?.relationship), `Cross-file link relationship is missing: ${findingId}:${link?.finding_id ?? "<missing>"}`);
      if (linked) {
        addError(errors, array(linked.cross_file_links).some((candidate) => candidate?.finding_id === findingId), `Cross-file link is not reciprocal: ${findingId}:${link.finding_id}`);
        addError(errors, finding.primary_location?.source_id !== linked.primary_location?.source_id, `Cross-file link does not connect findings anchored in different sources: ${findingId}:${link.finding_id}`);
      }
    }
  }

  const expectedComments = new Set();
  const expectedRevisions = new Set();
  const expectedCrossReferences = new Set();
  const expectedPlaceholders = new Set();
  for (const source of sourceById.values()) {
    for (const comment of array(source.comments)) expectedComments.add(`${source.source_id}:${comment.id}`);
    for (const revision of array(source.revisions)) expectedRevisions.add(`${source.source_id}:${revision.id}`);
    for (const reference of array(source.cross_references).filter((item) => item?.status === "missing_candidate")) expectedCrossReferences.add(`${source.source_id}:${reference.id}`);
    for (const placeholder of array(source.placeholders)) expectedPlaceholders.add(`${source.source_id}:${placeholder.id}`);
  }
  const dispositions = ledger?.source_dispositions;
  validateDispositionSet({ records: dispositions?.comments, expectedKeys: expectedComments, label: "comment", findingIds, errors });
  validateDispositionSet({ records: dispositions?.revisions, expectedKeys: expectedRevisions, label: "revision", findingIds, errors });
  validateDispositionSet({ records: dispositions?.missing_cross_references, expectedKeys: expectedCrossReferences, label: "missing cross-reference", findingIds, errors });
  validateDispositionSet({ records: dispositions?.placeholders, expectedKeys: expectedPlaceholders, label: "placeholder", findingIds, errors });
  const commentDispositionByKey = new Map(array(dispositions?.comments).map((record) => [record.key, record]));
  for (const source of sourceById.values()) {
    for (const comment of array(source.comments)) {
      const key = `${source.source_id}:${comment.id}`;
      const disposition = commentDispositionByKey.get(key);
      if (
        MATERIAL_ECONOMIC_COMMENT_PATTERN.test(comment?.text ?? "")
        && disposition?.materiality !== "material_economic"
      ) {
        warnings.push(`Comment contains possible economic terms and should be human-classified: ${key}`);
      }
      if (disposition?.materiality === "material_economic") {
        const escalated = array(disposition?.finding_ids).some((findingId) => ["P0", "P1"].includes(findingById.get(findingId)?.priority));
        addError(errors, escalated || nonEmpty(disposition?.not_escalated_reason), `Ledger-classified material economic comment is neither escalated to P0/P1 nor explicitly declined: ${key}`);
      }
    }
  }

  if (![...findingById.values()].some((finding) => finding.priority === "P0")) warnings.push("No P0 finding was recorded; confirm this is intentional for the transaction stage");
  const result = {
    schema_version: 1,
    type: "investment-agreement-review-finding-ledger-approval",
    generated_at: new Date().toISOString(),
    passed: errors.length === 0,
    errors,
    warnings,
    source_inspection: { path: inspectionFile.path, sha256: inspectionFile.sha256 },
    finding_ledger: { path: ledgerFile.path, sha256: ledgerFile.sha256 },
    stats: {
      source_count: sourceById.size,
      finding_count: findingById.size,
      approved_finding_count: [...findingById.values()].filter((finding) => finding.approval?.status === "approved").length,
      p0_count: [...findingById.values()].filter((finding) => finding.priority === "P0").length,
      p1_count: [...findingById.values()].filter((finding) => finding.priority === "P1").length,
      cross_file_link_count: [...findingById.values()].reduce((sum, finding) => sum + array(finding.cross_file_links).length, 0),
    },
  };
  if (outputPath) await writePrivateJsonAtomic(path.resolve(outputPath), result);
  return result;
}

function parseCli(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const token = argv[index];
    const value = argv[index + 1];
    if (!token?.startsWith("--") || value == null || value.startsWith("--")) throw new Error(`Invalid argument near ${token ?? "<missing>"}`);
    const key = token.slice(2);
    if (values[key] != null) throw new Error(`Duplicate option: --${key}`);
    values[key] = value;
  }
  for (const key of ["inspection", "ledger", "output"]) if (!values[key]) throw new Error(`Missing required option: --${key}`);
  return values;
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseCli(argv);
  const result = await validateFindingLedger({
    inspectionPath: values.inspection,
    ledgerPath: values.ledger,
    outputPath: values.output,
  });
  process.stdout.write(`${JSON.stringify({ output: path.resolve(values.output), passed: result.passed, errors: result.errors.length })}\n`);
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
