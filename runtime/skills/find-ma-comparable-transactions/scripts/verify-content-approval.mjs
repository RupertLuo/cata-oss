#!/usr/bin/env node

// Boundary: Comparable-transactions content verifier; checks declared sample math and evidence, never writes DOCX or makes inclusion judgments.

import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PRIMARY_TYPES = new Set(["exchange", "regulatory", "company_filing", "transaction_report", "valuation_report", "completion_announcement"]);

function text(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is required`);
  return value.trim();
}

async function regularFile(filePath, label) {
  const absolute = path.resolve(filePath ?? "");
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  return absolute;
}

async function hashFile(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function parseDate(value, label) {
  const raw = text(value, label);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(raw)) throw new Error(`${label} must use YYYY-MM-DD`);
  const date = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(date.valueOf())) throw new Error(`${label} is invalid`);
  return date;
}

function normalizeUrl(value) {
  const parsed = new URL(text(value, "source.url"));
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(?:utm_.+|spm|from|source)$/iu.test(key)) parsed.searchParams.delete(key);
  }
  parsed.hostname = parsed.hostname.toLowerCase();
  return parsed.toString();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function close(actual, expected) {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-9;
}

export async function verifyTransactionContentApproval({ approvalPath, frozenContentPath }) {
  const absoluteApproval = await regularFile(approvalPath, "Content approval");
  const absoluteContent = await regularFile(frozenContentPath, "Frozen content");
  const approval = JSON.parse(await readFile(absoluteApproval, "utf8"));
  if (approval?.schema_version !== 2 || approval?.skill_id !== "find-ma-comparable-transactions") {
    throw new Error("Content approval schema or skill_id is invalid");
  }
  const contentHash = await hashFile(absoluteContent);
  if (path.resolve(approval.frozen_content?.path ?? "") !== absoluteContent || approval.frozen_content?.sha256 !== contentHash) {
    throw new Error("Content approval does not match frozen content");
  }
  const cutoff = parseDate(approval.cutoff_date, "cutoff_date");
  if (![3, 5].includes(approval.window_years)) throw new Error("window_years must be 3 or 5");
  if (approval.window_years === 5 && !(Number.isInteger(approval.three_year_eligible_count) && approval.three_year_eligible_count < 5)) {
    throw new Error("Five-year expansion requires fewer than five eligible three-year cases");
  }
  const threshold = new Date(cutoff);
  threshold.setUTCFullYear(threshold.getUTCFullYear() - approval.window_years);

  if (!Array.isArray(approval.sources) || approval.sources.length === 0) throw new Error("sources must not be empty");
  const sources = new Map();
  const urls = new Set();
  for (const source of approval.sources) {
    const id = text(source.source_id, "source_id");
    if (sources.has(id)) throw new Error(`Duplicate source_id: ${id}`);
    const url = normalizeUrl(source.url);
    if (urls.has(url)) throw new Error(`Duplicate normalized source URL: ${url}`);
    urls.add(url);
    if (source.opened !== true) throw new Error(`Source ${id} was not opened`);
    text(source.locator, `source ${id} locator`);
    text(source.source_type, `source ${id} source_type`);
    sources.set(id, source);
  }

  if (!Array.isArray(approval.cases) || approval.cases.length === 0) throw new Error("cases must not be empty");
  const cases = new Map();
  const metricValues = new Map();
  for (const item of approval.cases) {
    const caseId = text(item.case_id, "case_id");
    if (cases.has(caseId)) throw new Error(`Duplicate case_id: ${caseId}`);
    const decision = text(item.decision, `case ${caseId} decision`);
    if (!new Set(["include", "exclude"]).has(decision)) throw new Error(`Invalid decision for ${caseId}`);
    const announced = decision === "include" || item.announcement_date != null
      ? parseDate(item.announcement_date, `case ${caseId} announcement_date`)
      : null;
    const sourceRefs = Array.isArray(item.source_refs) ? item.source_refs : [];
    const linked = sourceRefs.map((id) => {
      const source = sources.get(id);
      if (!source) throw new Error(`Case ${caseId} references unknown source ${id}`);
      return source;
    });
    if (decision === "include") {
      if (item.control_acquired !== true) throw new Error(`Included case ${caseId} does not establish control`);
      if (announced < threshold || announced > cutoff) throw new Error(`Included case ${caseId} falls outside the declared window`);
      if (!linked.some((source) => PRIMARY_TYPES.has(source.source_type))) throw new Error(`Included case ${caseId} lacks a primary transaction source`);
    } else {
      text(item.exclusion_reason, `case ${caseId} exclusion_reason`);
    }
    if (!Array.isArray(item.metrics)) item.metrics = [];
    for (const metric of item.metrics) {
      const metricId = text(metric.metric, `case ${caseId} metric`);
      if (!Number.isFinite(metric.value)) throw new Error(`Case ${caseId} metric ${metricId} is not numeric`);
      if (metric.reliable === true) {
        text(metric.numerator_basis, `${caseId}/${metricId} numerator_basis`);
        text(metric.denominator_basis, `${caseId}/${metricId} denominator_basis`);
        text(metric.period, `${caseId}/${metricId} period`);
        text(metric.currency, `${caseId}/${metricId} currency`);
        for (const sourceId of [metric.numerator_source_id, metric.denominator_source_id]) {
          if (!sources.has(sourceId)) throw new Error(`${caseId}/${metricId} references unknown calculation source ${sourceId}`);
        }
        metricValues.set(`${caseId}\u0001${metricId}`, metric.value);
      }
    }
    cases.set(caseId, item);
  }

  if (!Array.isArray(approval.statistics)) throw new Error("statistics must be an array");
  const seenMetrics = new Set();
  for (const stat of approval.statistics) {
    const metric = text(stat.metric, "stat.metric");
    if (seenMetrics.has(metric)) throw new Error(`Duplicate statistic metric: ${metric}`);
    seenMetrics.add(metric);
    if (!Array.isArray(stat.case_ids) || stat.case_ids.length === 0) throw new Error(`Statistic ${metric} has no cases`);
    if (new Set(stat.case_ids).size !== stat.case_ids.length) throw new Error(`Statistic ${metric} repeats case IDs`);
    const values = stat.case_ids.map((caseId) => {
      const item = cases.get(caseId);
      if (!item || item.decision !== "include") throw new Error(`Statistic ${metric} includes excluded or unknown case ${caseId}`);
      const value = metricValues.get(`${caseId}\u0001${metric}`);
      if (!Number.isFinite(value)) throw new Error(`Statistic ${metric} uses unreliable or missing value for ${caseId}`);
      return value;
    });
    const expected = { min: Math.min(...values), max: Math.max(...values), median: median(values) };
    for (const field of ["min", "max", "median"]) {
      if (!close(stat[field], expected[field])) throw new Error(`Statistic ${metric} ${field} is incorrect; expected ${expected[field]}`);
    }
  }

  const includedCaseCount = [...cases.values()].filter((item) => item.decision === "include").length;
  if (includedCaseCount > 10) throw new Error("Included case count must not exceed ten");
  const deliveryStatus = includedCaseCount >= 5 && approval.statistics.length > 0
    ? "verified_complete"
    : includedCaseCount > 0
      ? "verified_partial"
      : "evidence_gap";

  return {
    status: "content_approved",
    delivery_status: deliveryStatus,
    approval_path: absoluteApproval,
    approval_sha256: await hashFile(absoluteApproval),
    content_sha256: contentHash,
    included_case_count: includedCaseCount,
    excluded_case_count: cases.size - includedCaseCount,
    statistic_count: approval.statistics.length,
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
  verifyTransactionContentApproval({ approvalPath: values.approval, frozenContentPath: values.content })
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
