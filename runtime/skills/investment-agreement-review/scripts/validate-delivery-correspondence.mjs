#!/usr/bin/env node

// Boundary: Deterministic cross-artifact gate for investment-agreement-review; verifies finding-to-report/comment/revision mappings and current hashes without creating professional content.

import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { inspectDocx } from "./ooxml-inspection-core.mjs";
import { writePrivateJsonAtomic } from "./safe-fs.mjs";
import { validateFindingLedger } from "./validate-finding-ledger.mjs";

const REQUIRED_REPORT_TERMS = Object.freeze([
  "审阅范围",
  "总体判断",
  "跨文件冲突",
  "补充材料",
  "人工复核",
]);
const NEGATIVE_REPORT_PATTERN = /没有|并无|不存在|未(?:约定|规定|写明|提及|发现|见|提供|包含|定位到)|不包含|缺失|无相关(?:条款|约定|安排|材料)/u;
const NEGATIVE_REPORT_MARKER = /〔NEG-(P[012]-\d{3,})〕/gu;
const ABSOLUTE_CLAUSE_ABSENCE = /(?:协议|文件|条款).{0,24}(?:没有|并无|不存在|未约定|未规定|未写明|未提及|不包含|缺失)|(?:没有|并无|不存在|未约定|未规定|未写明|未提及|不包含|缺失).{0,24}(?:协议|文件|条款)/u;
const QUALIFIED_REPORT_PATTERN = /无法(?:确认|证明|判断|闭合)|尚不能(?:确认|证明|判断)|待(?:确认|核实|补充|查明)|现有材料(?:不足|无法)|材料(?:不足|未提供)|在(?:已审|当前可检索)范围内(?:未见|未发现|未定位到)/u;
const CLAUSE_HEADERS = Object.freeze([
  "条款类别（名称）",
  "协议对应位置",
  "核心内容",
  "风险等级",
  "具体风险提示（说明）",
  "依据的法律法规（如有）或者原因",
  "建议的动作",
  "是否需要人为复核",
]);

export function isFixedLegalBoundaryHeading(line) {
  return String(line ?? "").split("\t")[0].trim() === "法律边界与缺失文件";
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

async function regularFile(filePath, label) {
  const absolute = path.resolve(filePath);
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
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

function exactClauseTable(cells) {
  const tables = new Map();
  for (const cell of cells) {
    const match = String(cell.locator ?? "").match(/^(word\/document\.xml#tbl\d+)\/tr(\d+)\/tc(\d+)$/u);
    if (!match) continue;
    const [, table, rowText, cellText] = match;
    const rows = tables.get(table) ?? new Map();
    const row = rows.get(Number(rowText)) ?? [];
    row[Number(cellText) - 1] = cell.text;
    rows.set(Number(rowText), row);
    tables.set(table, rows);
  }
  for (const [table, rows] of tables) {
    if (JSON.stringify(rows.get(1) ?? []) === JSON.stringify(CLAUSE_HEADERS)) return table;
  }
  return null;
}

function exactRecords(records, idKey, expectedIds, label, errors) {
  const actual = new Set();
  for (const record of array(records)) {
    const id = record?.[idKey];
    addError(errors, typeof id === "string" && id.length > 0, `${label} has no ${idKey}`);
    if (!id) continue;
    addError(errors, !actual.has(id), `Duplicate ${label}: ${id}`);
    actual.add(id);
    addError(errors, expectedIds.has(id), `Unknown ${label}: ${id}`);
  }
  for (const id of expectedIds) addError(errors, actual.has(id), `Missing ${label}: ${id}`);
  return actual;
}

export async function validateDeliveryCorrespondence({ inspectionPath, ledgerPath, deliveryMapPath, outputPath }) {
  const [inspectionFile, ledgerFile, mapFile] = await Promise.all([
    regularFile(inspectionPath, "Source inspection"),
    regularFile(ledgerPath, "Finding ledger"),
    regularFile(deliveryMapPath, "Delivery map"),
  ]);
  const inspection = parseJson(inspectionFile.bytes, "Source inspection");
  const ledger = parseJson(ledgerFile.bytes, "Finding ledger");
  const deliveryMap = parseJson(mapFile.bytes, "Delivery map");
  const errors = [];
  const warnings = [];
  const ledgerApproval = await validateFindingLedger({ inspectionPath: inspectionFile.path, ledgerPath: ledgerFile.path });
  addError(errors, ledgerApproval.passed, `Finding ledger approval failed with ${ledgerApproval.errors.length} error(s)`);
  addError(errors, deliveryMap?.schema_version === 1 && deliveryMap?.type === "investment-agreement-review-delivery-map", "Delivery-map schema or type is invalid");
  addError(errors, deliveryMap?.finding_ledger_sha256 === ledgerFile.sha256, "Delivery map is not bound to the current finding ledger");

  const reportFile = await regularFile(deliveryMap?.report?.path ?? "", "Independent review report");
  addError(errors, deliveryMap?.report?.sha256 === reportFile.sha256, "Independent report hash is stale");
  const reportInspection = await inspectDocx(reportFile.path, { sourceId: "independent-report" });
  const reportText = reportInspection.visible_text;
  addError(errors, reportText.includes(ledger?.review_context?.perspective ?? ""), "Independent report does not disclose the review perspective");
  addError(errors, /不构成.{0,12}(?:正式)?法律意见/u.test(reportText), "Independent report lacks the non-legal-opinion limitation");
  for (const term of REQUIRED_REPORT_TERMS) addError(errors, reportText.includes(term), `Independent report lacks required section: ${term}`);
  const reportCells = reportInspection.located_records.filter((record) => record.channel === "table_cell");
  const reportCellByPath = new Map(reportCells.map((cell) => [cell.locator, cell]));
  addError(errors, exactClauseTable(reportCells) != null, "Independent report lacks the exact eight-column clause-review table");

  const approvedFindings = array(ledger?.findings).filter((finding) => finding?.approval?.status === "approved");
  const approvedIds = new Set(approvedFindings.map((finding) => finding.finding_id));
  const findingById = new Map(array(ledger?.findings).map((finding) => [finding.finding_id, finding]));
  const negativeMarkers = new Set();
  for (const [index, line] of reportText.split(/\r?\n/u).entries()) {
    if (isFixedLegalBoundaryHeading(line)) continue;
    const markers = [...line.matchAll(NEGATIVE_REPORT_MARKER)].map((match) => match[1]);
    for (const marker of markers) negativeMarkers.add(marker);
    if (!NEGATIVE_REPORT_PATTERN.test(line)) continue;
    addError(errors, markers.length > 0, `Unregistered negative conclusion at report line ${index + 1}: ${line.slice(0, 160)}`);
    for (const marker of markers) {
      const finding = findingById.get(marker);
      addError(errors, approvedIds.has(marker), `Negative conclusion references an unapproved or unknown finding: ${marker}`);
      if (!finding) continue;
      addError(errors, ["confirmed_absence", "qualified_absence", "risk_gap"].includes(finding.conclusion_type), `Negative conclusion uses an incompatible finding type: ${marker}`);
      if (ABSOLUTE_CLAUSE_ABSENCE.test(line)) {
        addError(errors, finding.conclusion_type === "confirmed_absence", `Absolute clause-absence wording is not backed by a confirmed-absence finding: ${marker}`);
      }
      if (finding.conclusion_type === "qualified_absence") {
        addError(errors, QUALIFIED_REPORT_PATTERN.test(line) && !ABSOLUTE_CLAUSE_ABSENCE.test(line), `Qualified-absence report wording is over-certain: ${marker}`);
      }
    }
  }
  for (const marker of negativeMarkers) addError(errors, findingById.has(marker), `Report contains an unknown negative marker: ${marker}`);
  exactRecords(deliveryMap?.report_entries, "finding_id", approvedIds, "report finding entry", errors);
  for (const entry of array(deliveryMap?.report_entries)) {
    const findingId = entry?.finding_id;
    addError(errors, /^word\/document\.xml#tbl\d+\/tr\d+\/tc\d+$/u.test(entry?.document_locator ?? ""), `Report entry path is invalid: ${findingId ?? "<missing>"}`);
    addError(errors, typeof entry?.quote === "string" && entry.quote.includes(findingId ?? "<missing>"), `Report entry quote does not contain finding id: ${findingId ?? "<missing>"}`);
    if (!entry?.document_locator || !entry?.quote) continue;
    const node = reportCellByPath.get(entry.document_locator);
    addError(errors, Boolean(node), `Report entry must map to an inventoried table cell: ${findingId}`);
    addError(errors, node?.text?.includes(entry.quote), `Report entry quote cannot be found at mapped path: ${findingId}`);
    addError(errors, node?.text?.includes(findingId), `Report entry path does not contain finding id: ${findingId}`);
  }
  for (const finding of approvedFindings) addError(errors, reportText.includes(finding.finding_id), `Approved finding is absent from independent report: ${finding.finding_id}`);
  for (const finding of array(ledger?.findings).filter((item) => item?.approval?.status !== "approved")) {
    addError(errors, !reportText.includes(finding.finding_id), `Unapproved finding appears in independent report: ${finding.finding_id}`);
  }

  const manifestFile = await regularFile(deliveryMap?.agreement_delivery_manifest?.path ?? "", "Agreement delivery manifest");
  addError(errors, deliveryMap?.agreement_delivery_manifest?.sha256 === manifestFile.sha256, "Agreement delivery manifest hash is stale");
  const manifest = parseJson(manifestFile.bytes, "Agreement delivery manifest");
  addError(errors, manifest?.schema_version === 1 && manifest?.type === "investment-agreement-review-agreement-delivery", "Agreement delivery manifest schema or type is invalid");
  addError(errors, manifest?.status === "complete", "Agreement delivery manifest is not complete");
  addError(errors, manifest?.source_inspection?.sha256 === inspectionFile.sha256, "Agreement delivery manifest uses a different source inspection");
  addError(errors, manifest?.finding_ledger?.sha256 === ledgerFile.sha256, "Agreement delivery manifest uses a different finding ledger");

  const sourceById = new Map(array(inspection?.sources).map((source) => [source.source_id, source]));
  const outputById = new Map(array(manifest?.outputs).map((output) => [output.source_id, output]));
  addError(errors, outputById.size === array(manifest?.outputs).length, "Agreement outputs contain missing or duplicate source ids");
  addError(errors, outputById.size === sourceById.size, "Agreement output source set differs from inspected inputs");
  for (const [sourceId, source] of sourceById) {
    const output = outputById.get(sourceId);
    addError(errors, output?.source_sha256 === source.sha256, `Agreement output source hash mismatch: ${sourceId}`);
    addError(errors, output?.status === "published", `Agreement output is not published: ${sourceId}`);
    if (!output?.final_path) continue;
    const [currentSource, currentOutput] = await Promise.all([
      regularFile(source.path, `Current source ${sourceId}`),
      regularFile(output.final_path, `Agreement output ${sourceId}`),
    ]);
    addError(errors, currentSource.sha256 === source.sha256, `Source changed after delivery: ${sourceId}`);
    addError(errors, currentOutput.sha256 === output.output_sha256, `Agreement output hash is stale: ${sourceId}`);
  }

  const outputNodesById = new Map();
  for (const [sourceId, output] of outputById) {
    if (!output?.final_path) continue;
    const derivativeInspection = await inspectDocx(output.final_path, { sourceId });
    const comments = derivativeInspection.record.comments;
    const revisions = derivativeInspection.record.revisions;
    outputNodesById.set(sourceId, {
      comments: new Map(comments.map((node) => [`word/comments.xml#comment[${node.id}]`, node])),
      revisions: new Map(revisions.map((node) => [node.id, node])),
    });
  }

  const expectedActionFindings = approvedFindings.filter((finding) => ["comment", "tracked_edit"].includes(finding.action?.type));
  const expectedActionIds = new Set(expectedActionFindings.map((finding) => finding.finding_id));
  exactRecords(manifest?.actions, "finding_id", expectedActionIds, "agreement action", errors);
  const actionById = new Map(array(manifest?.actions).map((action) => [action.finding_id, action]));
  for (const finding of approvedFindings.filter((item) => item.action?.type === "report_only")) {
    addError(errors, !actionById.has(finding.finding_id), `Report-only finding has an agreement action: ${finding.finding_id}`);
  }
  for (const finding of expectedActionFindings) {
    const action = actionById.get(finding.finding_id);
    addError(errors, action?.status === "written", `Agreement action is not written: ${finding.finding_id}`);
    addError(errors, action?.action_type === finding.action.type, `Agreement action type mismatch: ${finding.finding_id}`);
    addError(errors, action?.source_id === finding.action.target.source_id, `Agreement action source mismatch: ${finding.finding_id}`);
    addError(errors, action?.comment?.text?.includes(finding.finding_id), `Agreement comment lacks finding id: ${finding.finding_id}`);
    const output = outputById.get(action?.source_id);
    if (output?.final_path && action?.comment?.path) {
      const comment = outputNodesById.get(action.source_id)?.comments.get(action.comment.path);
      addError(errors, Boolean(comment), `Agreement comment path cannot be found: ${finding.finding_id}`);
      addError(errors, comment?.text === action.comment.text, `Agreement comment text mismatch: ${finding.finding_id}`);
      addError(errors, comment?.author === manifest.author, `Agreement comment author mismatch: ${finding.finding_id}`);
      const anchors = array(comment?.anchors);
      addError(errors, anchors.length === 1 && anchors[0]?.locator === action.comment.anchored_to, `Agreement comment anchor mapping mismatch: ${finding.finding_id}`);
      addError(errors, anchors.length === 1 && anchors[0]?.locator === action.target_path, `Agreement comment anchor does not resolve to approved target: ${finding.finding_id}`);
    }
    if (finding.action.type === "tracked_edit") {
      addError(errors, Boolean(action?.revision?.deleted && action?.revision?.inserted), `Tracked finding lacks revision mapping: ${finding.finding_id}`);
      for (const [role, expectedType, expectedText] of [
        ["deleted", "del", finding.action.target.find_text],
        ["inserted", "ins", finding.action.target.replace_text],
      ]) {
        const revisionMap = action?.revision?.[role];
        const fragmentMaps = Array.isArray(revisionMap?.fragments)
          ? revisionMap.fragments
          : revisionMap?.path ? [revisionMap] : [];
        addError(errors, fragmentMaps.length > 0, `Agreement revision fragments are missing: ${finding.finding_id}:${role}`);
        if (!output?.final_path || fragmentMaps.length === 0) continue;
        const revisions = fragmentMaps.map((fragment) => outputNodesById.get(action.source_id)?.revisions.get(fragment.path));
        addError(errors, revisions.every(Boolean), `Agreement revision path cannot be found: ${finding.finding_id}:${role}`);
        addError(errors, revisions.every((revision) => revision?.type === expectedType), `Agreement revision type mismatch: ${finding.finding_id}:${role}`);
        addError(errors, revisions.map((revision) => revision?.text ?? "").join("") === expectedText, `Agreement revision text mismatch: ${finding.finding_id}:${role}`);
        addError(errors, revisions.every((revision) => revision?.author === manifest.author), `Agreement revision author mismatch: ${finding.finding_id}:${role}`);
        addError(errors, revisions.every((revision) => revision?.locator === action.target_path), `Agreement revision target mismatch: ${finding.finding_id}:${role}`);
      }
    } else {
      addError(errors, action?.revision == null, `Comment-only finding unexpectedly has a revision: ${finding.finding_id}`);
    }
  }

  const result = {
    schema_version: 1,
    type: "investment-agreement-review-delivery-correspondence-approval",
    generated_at: new Date().toISOString(),
    passed: errors.length === 0,
    errors,
    warnings,
    source_inspection: { path: inspectionFile.path, sha256: inspectionFile.sha256 },
    finding_ledger: { path: ledgerFile.path, sha256: ledgerFile.sha256 },
    delivery_map: { path: mapFile.path, sha256: mapFile.sha256 },
    report: { path: reportFile.path, sha256: reportFile.sha256 },
    agreement_delivery_manifest: { path: manifestFile.path, sha256: manifestFile.sha256 },
    stats: {
      approved_findings: approvedIds.size,
      report_entries: array(deliveryMap?.report_entries).length,
      agreement_actions: array(manifest?.actions).length,
      published_agreement_outputs: array(manifest?.outputs).filter((output) => output.status === "published").length,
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
  for (const key of ["inspection", "ledger", "delivery-map", "output"]) if (!values[key]) throw new Error(`Missing required option: --${key}`);
  return values;
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseCli(argv);
  const result = await validateDeliveryCorrespondence({
    inspectionPath: values.inspection,
    ledgerPath: values.ledger,
    deliveryMapPath: values["delivery-map"],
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
