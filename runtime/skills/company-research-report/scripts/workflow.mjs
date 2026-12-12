#!/usr/bin/env node

// Boundary: Company-research deterministic approval workflow; owns frozen-input hashes, structural evidence/report checks, and delivery receipts, not research prose, factual judgment, model orchestration, rendering, server, or UI behavior.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";

const execFileAsync = promisify(execFile);
const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACT_EVIDENCE_VALIDATOR = path.join(
  SCRIPT_DIRECTORY,
  "artifact_evidence_validator.py",
);

export const RUN_SCHEMA_VERSION = 3;
export const CONTENT_APPROVAL_SCHEMA_VERSION = 3;
export const DELIVERY_APPROVAL_SCHEMA_VERSION = 1;

export const MINIMUM_CHINESE_BODY_CHARACTERS = 10_000;
export const MINIMUM_ENGLISH_BODY_WORDS = 6_000;
export const MAXIMUM_BULLET_TEXT_RATIO = 0.2;
export const MINIMUM_DECISION_TABLE_COUNT = 6;
export const MINIMUM_VISUAL_EXHIBIT_COUNT = 2;
export const MINIMUM_CHAPTER_CONCLUSION_COUNT = 8;
export const MAXIMUM_CHINESE_PARAGRAPH_CHARACTERS = 320;
export const MAXIMUM_ENGLISH_PARAGRAPH_WORDS = 180;

const COLLOQUIAL_PATTERNS = [
  /说白了/gu,
  /简单来说/gu,
  /说到底/gu,
  /归根结底就是/gu,
  /到底能不能/gu,
  /还能撑多久/gu,
  /值不值得投/gu,
  /经营驱动树/gu,
  /历史[—-]预测桥/gu,
  /收入驱动桥/gu,
  /验证框架/gu,
  /(?:增长|业务|数据|增长机制|商业模式)飞轮/gu,
  /(?:核心|关键|战略|增长|业务|运营)抓手/gu,
  /(?:我|我们|笔者)认为/gu,
  /在我看来/gu,
  /\bin my opinion\b/giu,
  /\bwe think\b/giu,
  /\bsimply put\b/giu,
  /\bat the end of the day\b/giu,
];

const RUN_STATE_NAME = "run-state.json";
const CONTENT_APPROVAL_NAME = "content-approval.json";
const DELIVERY_APPROVAL_NAME = "delivery-approval.json";
const MARKER_NAME = ".company-research-report-run";

const PRIMARY_SOURCE_CLASSES = new Set([
  "primary_regulator",
  "primary_exchange",
  "primary_filing",
  "primary_company",
  "primary_contractual",
  "primary_official_statistics",
]);
const SECONDARY_SOURCE_CLASSES = new Set([
  "secondary_research",
  "secondary_media",
  "secondary_database",
]);
const SOURCE_CLASSES = new Set([
  ...PRIMARY_SOURCE_CLASSES,
  ...SECONDARY_SOURCE_CLASSES,
  "user_material",
]);
const READ_STATUSES = new Set(["full_text_read", "structured_data_received"]);
const CLAIM_TYPES = new Set([
  "verified_fact",
  "management_claim",
  "analysis",
  "assumption",
  "unknown",
]);
const CLAIM_STATUSES = new Map([
  ["verified_fact", new Set(["verified_primary", "verified_secondary"])],
  ["management_claim", new Set(["management_claim"])],
  ["analysis", new Set(["inference"])],
  ["assumption", new Set(["assumption"])],
  ["unknown", new Set(["unverified", "conflicted"])],
]);
const CLAIM_DELIVERY_ACTIONS = new Map([
  ["verified_fact", new Set(["retain"])],
  ["management_claim", new Set(["retain_with_disclosure", "exclude"])],
  ["analysis", new Set(["retain_with_disclosure", "exclude"])],
  ["assumption", new Set(["retain_with_disclosure", "exclude"])],
  ["unknown", new Set(["retain_with_disclosure", "exclude"])],
]);
const TRACKING_PARAMETERS = new Set([
  "fbclid",
  "gclid",
  "spm",
]);
const FORMAT_EXTENSIONS = new Map([
  ["docx", new Set([".docx"])],
  ["html", new Set([".html", ".htm"])],
  ["pdf", new Set([".pdf"])],
  ["markdown", new Set([".md", ".markdown"])],
]);

function now() {
  return new Date().toISOString();
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function requiredBoolean(value, label) {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function requiredArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function stripMarkdownForCounting(line) {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[@[^\]]+\]/gu, " ")
    .replace(/`[^`]*`/gu, " ")
    .replace(/<https?:\/\/[^>]+>/giu, " ")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/^\s{0,3}(?:[-+*]|\d+[.)])\s+/u, "")
    .replace(/[>*_~#]/gu, " ");
}

function isExcludedHeading(heading) {
  return /(?:^|[、.：:\s])(?:目录|来源(?:台账(?:与限制)?|与限制)?|参考(?:文献|资料)?|table of contents|sources?|references?)(?:$|[、.：:\s])/iu
    .test(heading.trim());
}

function countLatinWords(text) {
  return text.match(/\p{Script=Latin}+(?:['’\-]\p{Script=Latin}+)*/gu)?.length ?? 0;
}

export function analyzeReportMarkdown(markdown) {
  if (typeof markdown !== "string") throw new Error("Evidence-backed master must be text");
  const withoutFrontmatter = markdown.replace(/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/u, "");
  const withoutComments = withoutFrontmatter.replace(/<!--[\s\S]*?-->/gu, " ");
  const countableLines = [];
  const bulletLines = [];
  const proseParagraphs = [];
  const colloquialStyleHits = new Set();
  let inFence = false;
  let excludedHeadingLevel = null;
  let currentParagraph = [];
  let decisionTableCount = 0;
  let visualExhibitCount = 0;
  let chapterConclusionCount = 0;

  const flushParagraph = () => {
    if (currentParagraph.length > 0) {
      proseParagraphs.push(currentParagraph.join(" ").trim());
      currentParagraph = [];
    }
  };

  for (const rawLine of withoutComments.split(/\r?\n/u)) {
    if (/^\s*```/u.test(rawLine)) {
      flushParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = rawLine.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u);
    if (headingMatch) {
      flushParagraph();
      const headingLevel = headingMatch[1].length;
      if (excludedHeadingLevel === null || headingLevel <= excludedHeadingLevel) {
        excludedHeadingLevel = isExcludedHeading(headingMatch[2]) ? headingLevel : null;
      }
      continue;
    }
    if (excludedHeadingLevel !== null || /^\s*$/u.test(rawLine) || /^\s*(?:---+|___+|\*\*\*+)\s*$/u.test(rawLine)) {
      flushParagraph();
      continue;
    }
    if (/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/u.test(rawLine)) {
      flushParagraph();
      decisionTableCount += 1;
      continue;
    }
    if (/^\s*\|.*\|\s*$/u.test(rawLine) || /^\s*[:|\- ]+\s*$/u.test(rawLine)) {
      flushParagraph();
      continue;
    }

    const imageMatches = [...rawLine.matchAll(/!\[([^\]]+)\]\(([^)]+)\)/gu)];
    if (imageMatches.length > 0) {
      flushParagraph();
      visualExhibitCount += imageMatches.length;
    }

    if (/^\s*>\s*\*\*(?:章节结论|Chapter conclusion)\s*[｜|].*(?:增强|削弱|限制|Strengthens|Weakens|Limits).*?\*\*/iu.test(rawLine)) {
      flushParagraph();
      chapterConclusionCount += 1;
    }

    const cleaned = stripMarkdownForCounting(rawLine).trim();
    if (cleaned === "") continue;
    countableLines.push(cleaned);
    if (/^\s{0,3}(?:[-+*]|\d+[.)])\s+/u.test(rawLine)) {
      flushParagraph();
      bulletLines.push(cleaned);
    } else if (imageMatches.length === 0 && !/^\s*>/u.test(rawLine)) {
      currentParagraph.push(cleaned);
    }
  }
  flushParagraph();

  const bodyText = countableLines.join("\n");
  const bulletText = bulletLines.join("\n");
  const hanCharacterCount = bodyText.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latinCharacterCount = bodyText.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const latinWordCount = countLatinWords(bodyText);
  const primaryLanguage = hanCharacterCount >= latinCharacterCount ? "zh" : "en";
  const bodyTextUnitCount = primaryLanguage === "zh" ? hanCharacterCount : latinWordCount;
  const bulletTextUnitCount = primaryLanguage === "zh"
    ? bulletText.match(/\p{Script=Han}/gu)?.length ?? 0
    : countLatinWords(bulletText);
  const bulletTextRatio = bodyTextUnitCount === 0 ? 0 : bulletTextUnitCount / bodyTextUnitCount;
  for (const pattern of COLLOQUIAL_PATTERNS) {
    for (const match of bodyText.matchAll(pattern)) colloquialStyleHits.add(match[0]);
  }
  const paragraphUnitCounts = proseParagraphs.map((paragraph) => (
    primaryLanguage === "zh"
      ? paragraph.match(/\p{Script=Han}/gu)?.length ?? 0
      : countLatinWords(paragraph)
  ));
  const maximumParagraphUnitCount = paragraphUnitCounts.length === 0
    ? 0
    : Math.max(...paragraphUnitCounts);
  const paragraphLimit = primaryLanguage === "zh"
    ? MAXIMUM_CHINESE_PARAGRAPH_CHARACTERS
    : MAXIMUM_ENGLISH_PARAGRAPH_WORDS;

  return {
    primary_language: primaryLanguage,
    body_text_unit: primaryLanguage === "zh" ? "han_character" : "latin_word",
    body_text_unit_count: bodyTextUnitCount,
    han_character_count: hanCharacterCount,
    latin_word_count: latinWordCount,
    bullet_text_unit_count: bulletTextUnitCount,
    bullet_text_ratio: bulletTextRatio,
    prose_paragraph_count: proseParagraphs.length,
    maximum_paragraph_unit_count: maximumParagraphUnitCount,
    overlong_paragraph_count: paragraphUnitCounts.filter((count) => count > paragraphLimit).length,
    maximum_paragraph_unit_limit: paragraphLimit,
    decision_table_count: decisionTableCount,
    visual_exhibit_count: visualExhibitCount,
    chapter_conclusion_count: chapterConclusionCount,
    colloquial_style_hits: [...colloquialStyleHits].sort(),
  };
}

export function validateReportQuality({ markdown, deliveryStatus } = {}) {
  const normalizedDeliveryStatus = requiredString(deliveryStatus, "delivery_status");
  if (normalizedDeliveryStatus === "evidence_gap") {
    throw new Error("evidence_gap cannot receive content_approved or become a formal company research report");
  }
  const metrics = analyzeReportMarkdown(markdown);

  if (metrics.primary_language === "zh"
    && metrics.body_text_unit_count < MINIMUM_CHINESE_BODY_CHARACTERS) {
    throw new Error(
      `Formal Chinese report requires at least ${MINIMUM_CHINESE_BODY_CHARACTERS} Han characters in net body text; got ${metrics.body_text_unit_count}`,
    );
  }
  if (metrics.primary_language === "en"
    && metrics.body_text_unit_count < MINIMUM_ENGLISH_BODY_WORDS) {
    throw new Error(
      `Formal English report requires at least ${MINIMUM_ENGLISH_BODY_WORDS} words in net body text; got ${metrics.body_text_unit_count}`,
    );
  }
  if (metrics.bullet_text_ratio > MAXIMUM_BULLET_TEXT_RATIO) {
    throw new Error(
      `Bullet text ratio must not exceed ${MAXIMUM_BULLET_TEXT_RATIO}; got ${metrics.bullet_text_ratio.toFixed(4)}`,
    );
  }
  if (metrics.overlong_paragraph_count > 0) {
    throw new Error(
      `Formal report paragraphs must not exceed ${metrics.maximum_paragraph_unit_limit} ${metrics.body_text_unit}; got ${metrics.overlong_paragraph_count} overlong paragraph(s), maximum ${metrics.maximum_paragraph_unit_count}`,
    );
  }
  if (metrics.decision_table_count < MINIMUM_DECISION_TABLE_COUNT) {
    throw new Error(
      `Formal report requires at least ${MINIMUM_DECISION_TABLE_COUNT} decision-useful Markdown tables; got ${metrics.decision_table_count}`,
    );
  }
  if (metrics.visual_exhibit_count < MINIMUM_VISUAL_EXHIBIT_COUNT) {
    throw new Error(
      `Formal report requires at least ${MINIMUM_VISUAL_EXHIBIT_COUNT} local visual exhibits referenced from Markdown; got ${metrics.visual_exhibit_count}`,
    );
  }
  if (metrics.chapter_conclusion_count < MINIMUM_CHAPTER_CONCLUSION_COUNT) {
    throw new Error(
      `Formal report requires at least ${MINIMUM_CHAPTER_CONCLUSION_COUNT} chapter-conclusion callouts; got ${metrics.chapter_conclusion_count}`,
    );
  }
  if (metrics.colloquial_style_hits.length > 0) {
    throw new Error(
      `Formal report contains disallowed colloquial, first-person, or client-facing template wording: ${metrics.colloquial_style_hits.join(", ")}`,
    );
  }

  return {
    ...metrics,
    minimum_body_text_unit_count: metrics.primary_language === "zh"
      ? MINIMUM_CHINESE_BODY_CHARACTERS
      : MINIMUM_ENGLISH_BODY_WORDS,
    maximum_bullet_text_ratio: MAXIMUM_BULLET_TEXT_RATIO,
    minimum_decision_table_count: MINIMUM_DECISION_TABLE_COUNT,
    minimum_visual_exhibit_count: MINIMUM_VISUAL_EXHIBIT_COUNT,
    minimum_chapter_conclusion_count: MINIMUM_CHAPTER_CONCLUSION_COUNT,
  };
}

async function regularFile(filePath, label) {
  const absolute = path.resolve(requiredString(filePath, label));
  let stat;
  try {
    stat = await lstat(absolute);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`${label} does not exist: ${absolute}`);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  }
  return absolute;
}

async function regularDirectory(directoryPath, label, { create = false } = {}) {
  const absolute = path.resolve(requiredString(directoryPath, label));
  if (create) await mkdir(absolute, { recursive: true });
  let stat;
  try {
    stat = await lstat(absolute);
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`${label} does not exist: ${absolute}`);
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink directory: ${absolute}`);
  }
  return absolute;
}

async function sha256File(filePath) {
  const absolute = await regularFile(filePath, "Hashed file");
  return createHash("sha256").update(await readFile(absolute)).digest("hex");
}

async function readJson(filePath, label) {
  const absolute = await regularFile(filePath, label);
  try {
    return { absolute, value: JSON.parse(await readFile(absolute, "utf8")) };
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

async function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, filePath);
}

export function normalizeResource(resource) {
  const raw = requiredString(resource, "source.url_or_file");
  if (/^https?:\/\//iu.test(raw)) {
    const url = new URL(raw);
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_") || TRACKING_PARAMETERS.has(key.toLowerCase())) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/u, "");
    return url.toString();
  }
  if (!path.isAbsolute(raw)) throw new Error("Local source url_or_file must be an absolute path");
  return path.resolve(raw);
}

export function validateSourceRegistry(registry) {
  if (registry?.schema_version !== 1) throw new Error("Source registry schema_version must be 1");
  const sources = requiredArray(registry.sources, "sources");
  if (sources.length === 0) throw new Error("Source registry must contain at least one source");

  const byId = new Map();
  const normalizedResources = new Map();
  const classCounts = {};
  for (const [index, source] of sources.entries()) {
    const prefix = `sources[${index}]`;
    const sourceId = requiredString(source?.source_id, `${prefix}.source_id`);
    if (byId.has(sourceId)) throw new Error(`Duplicate source_id: ${sourceId}`);
    for (const key of ["title", "publisher", "published_at", "retrieved_at", "applicable_entity", "applicable_period"]) {
      requiredString(source?.[key], `${prefix}.${key}`);
    }
    const sourceClass = requiredString(source?.source_class, `${prefix}.source_class`);
    if (!SOURCE_CLASSES.has(sourceClass)) throw new Error(`Unknown source_class for ${sourceId}: ${sourceClass}`);
    const readStatus = requiredString(source?.read_status, `${prefix}.read_status`);
    if (!READ_STATUSES.has(readStatus)) {
      throw new Error(`Source ${sourceId} is not actually read: ${readStatus}`);
    }
    const normalizedResource = normalizeResource(source?.url_or_file);
    const previous = normalizedResources.get(normalizedResource);
    if (previous) {
      throw new Error(`Duplicate normalized source resource: ${previous} and ${sourceId}`);
    }
    normalizedResources.set(normalizedResource, sourceId);
    classCounts[sourceClass] = (classCounts[sourceClass] ?? 0) + 1;
    byId.set(sourceId, {
      ...source,
      normalized_resource: normalizedResource,
      is_primary: PRIMARY_SOURCE_CLASSES.has(sourceClass),
    });
  }

  return {
    byId,
    statistics: {
      registered_source_count: sources.length,
      unique_resource_count: normalizedResources.size,
      unique_primary_source_count: [...byId.values()].filter((source) => source.is_primary).length,
      source_class_counts: classCounts,
    },
  };
}

function claimMetricKey(claim) {
  return [claim.entity, claim.period, claim.metric, claim.scope].join(" | ");
}

function locatorSupportsPrimarySource(claim, sourceMap) {
  return requiredArray(claim.locators, `${claim.claim_id}.locators`).some((item) => {
    if (!item || typeof item !== "object") return false;
    const source = sourceMap.get(item.source_id);
    return source?.is_primary && typeof item.locator === "string" && item.locator.trim() !== "";
  });
}

function locatedSourceIds(claim) {
  return new Set(
    requiredArray(claim.locators, `${claim.claim_id}.locators`)
      .filter((item) => item && typeof item === "object" && typeof item.locator === "string" && item.locator.trim() !== "")
      .map((item) => item.source_id),
  );
}

export function validateClaimLedger(ledger, sourceMap) {
  if (ledger?.schema_version !== 1) throw new Error("Claim ledger schema_version must be 1");
  const claims = requiredArray(ledger.claims, "claims");
  if (claims.length === 0) throw new Error("Claim ledger must contain at least one claim");

  const byId = new Map();
  const metricKeys = new Map();
  const approvedClaimIds = [];
  const degradedClaimIds = [];
  const excludedClaimIds = [];
  let verifiedFactCount = 0;
  let criticalClaimCount = 0;
  let criticalVerifiedFactCount = 0;
  let criticalPrimaryCoveredCount = 0;
  let criticalLocatorCoveredCount = 0;
  let criticalSecondaryOnlyCount = 0;
  let unresolvedConflictCount = 0;
  const conflictedClaimIds = [];

  for (const [index, claim] of claims.entries()) {
    const prefix = `claims[${index}]`;
    const claimId = requiredString(claim?.claim_id, `${prefix}.claim_id`);
    if (byId.has(claimId)) throw new Error(`Duplicate claim_id: ${claimId}`);
    for (const key of ["claim_text", "entity", "period", "metric", "scope"]) {
      requiredString(claim?.[key], `${prefix}.${key}`);
    }
    const claimType = requiredString(claim?.claim_type, `${prefix}.claim_type`);
    if (!CLAIM_TYPES.has(claimType)) throw new Error(`Unknown claim_type for ${claimId}: ${claimType}`);
    const critical = requiredBoolean(claim?.critical, `${prefix}.critical`);
    if (critical) criticalClaimCount += 1;
    const status = requiredString(claim?.status, `${prefix}.status`);
    if (!CLAIM_STATUSES.get(claimType)?.has(status)) {
      throw new Error(`Claim ${claimId} status ${status} is incompatible with ${claimType}`);
    }
    const deliveryAction = requiredString(claim?.delivery_action, `${prefix}.delivery_action`);
    if (!CLAIM_DELIVERY_ACTIONS.get(claimType)?.has(deliveryAction)) {
      throw new Error(`Claim ${claimId} delivery_action ${deliveryAction} is incompatible with ${claimType}`);
    }
    if (Object.hasOwn(claim, "value")) {
      if (typeof claim.value !== "number" && typeof claim.value !== "string") {
        throw new Error(`${prefix}.value must be a number or string`);
      }
      requiredString(claim?.unit, `${prefix}.unit`);
    }
    const metricKey = claimMetricKey(claim);
    const previousClaim = metricKeys.get(metricKey);
    if (previousClaim) {
      throw new Error(`Duplicate claim metric key: ${metricKey} (${previousClaim}, ${claimId})`);
    }
    metricKeys.set(metricKey, claimId);

    const sourceIds = requiredArray(claim?.source_ids, `${prefix}.source_ids`);
    if (new Set(sourceIds).size !== sourceIds.length) {
      throw new Error(`Claim ${claimId} source_ids must not contain duplicates`);
    }
    for (const sourceId of sourceIds) {
      requiredString(sourceId, `${prefix}.source_ids[]`);
      if (!sourceMap.has(sourceId)) throw new Error(`Claim ${claimId} references unknown source_id ${sourceId}`);
    }
    const locators = requiredArray(claim?.locators, `${prefix}.locators`);
    for (const locator of locators) {
      const sourceId = requiredString(locator?.source_id, `${prefix}.locators[].source_id`);
      requiredString(locator?.locator, `${prefix}.locators[].locator`);
      if (!sourceIds.includes(sourceId)) {
        throw new Error(`Claim ${claimId} locator source ${sourceId} is not in source_ids`);
      }
    }

    const isQuantitative = Object.hasOwn(claim, "value");

    if (claimType === "verified_fact") {
      verifiedFactCount += 1;
      if (sourceIds.length === 0 || locators.length === 0) {
        throw new Error(`Verified fact ${claimId} requires at least one source and locator`);
      }
      const locatedSources = locatedSourceIds(claim);
      if (status === "verified_primary") {
        const hasPrimary = sourceIds.some((sourceId) => sourceMap.get(sourceId)?.is_primary);
        if (!hasPrimary || !locatorSupportsPrimarySource(claim, sourceMap)) {
          throw new Error(`Verified-primary fact ${claimId} requires a primary source and locator`);
        }
      }
      if (status === "verified_secondary") {
        const secondarySourceIds = sourceIds.filter((sourceId) => (
          SECONDARY_SOURCE_CLASSES.has(sourceMap.get(sourceId)?.source_class)
        ));
        const locatedSecondarySourceIds = new Set(
          secondarySourceIds.filter((sourceId) => locatedSources.has(sourceId)),
        );
        if (locatedSecondarySourceIds.size < 2) {
          throw new Error(`Verified-secondary fact ${claimId} requires two distinct secondary sources with locators`);
        }
      }
    }

    if (claimType === "verified_fact" && (critical || isQuantitative)) {
      if (critical) criticalVerifiedFactCount += 1;
      const hasPrimary = sourceIds.some((sourceId) => sourceMap.get(sourceId)?.is_primary);
      if (critical && hasPrimary) criticalPrimaryCoveredCount += 1;
      if (critical && !hasPrimary) criticalSecondaryOnlyCount += 1;
      if (status !== "verified_primary" || !hasPrimary) {
        throw new Error(`Critical or quantitative verified fact ${claimId} requires a primary source`);
      }
      if (!locatorSupportsPrimarySource(claim, sourceMap)) {
        throw new Error(`Critical or quantitative verified fact ${claimId} requires a primary-source locator`);
      }
      if (critical) criticalLocatorCoveredCount += 1;
    }
    if (claimType !== "verified_fact") {
      if (deliveryAction === "retain_with_disclosure") {
        requiredString(claim?.decision_use_disclosure, `${prefix}.decision_use_disclosure`);
        degradedClaimIds.push(claimId);
      } else {
        requiredString(claim?.exclusion_reason, `${prefix}.exclusion_reason`);
        excludedClaimIds.push(claimId);
      }
    }
    if (status === "conflicted") {
      unresolvedConflictCount += 1;
      conflictedClaimIds.push(claimId);
    }
    if (deliveryAction !== "exclude") approvedClaimIds.push(claimId);
    byId.set(claimId, claim);
  }

  const deliveryStatus = verifiedFactCount === 0
    ? "evidence_gap"
    : degradedClaimIds.length > 0 || excludedClaimIds.length > 0 || unresolvedConflictCount > 0
      ? "verified_partial"
      : "verified_complete";

  return {
    byId,
    approvedClaimIds: approvedClaimIds.sort(),
    degradedClaimIds: degradedClaimIds.sort(),
    excludedClaimIds: excludedClaimIds.sort(),
    conflictedClaimIds: conflictedClaimIds.sort(),
    deliveryStatus,
    statistics: {
      claim_count: claims.length,
      verified_fact_count: verifiedFactCount,
      critical_claim_count: criticalClaimCount,
      retained_claim_count: approvedClaimIds.length,
      degraded_claim_count: degradedClaimIds.length,
      excluded_claim_count: excludedClaimIds.length,
      critical_verified_fact_count: criticalVerifiedFactCount,
      critical_primary_covered_count: criticalPrimaryCoveredCount,
      critical_locator_covered_count: criticalLocatorCoveredCount,
      critical_secondary_only_count: criticalSecondaryOnlyCount,
      unresolved_conflict_count: unresolvedConflictCount,
      critical_primary_coverage_rate: criticalVerifiedFactCount === 0 ? 1 : criticalPrimaryCoveredCount / criticalVerifiedFactCount,
      critical_locator_coverage_rate: criticalVerifiedFactCount === 0 ? 1 : criticalLocatorCoveredCount / criticalVerifiedFactCount,
    },
  };
}

async function frozenFileRecord(filePath, label) {
  const absolute = await regularFile(filePath, label);
  return { path: absolute, sha256: await sha256File(absolute) };
}

export function extractMarkdownImageReferences(markdown) {
  if (typeof markdown !== "string") throw new Error("Evidence-backed master must be text");
  return [...markdown.matchAll(/!\[([^\]]+)\]\(([^)]+)\)/gu)].map((match, index) => {
    const alt = requiredString(match[1], `visual_assets[${index}].alt`);
    const target = requiredString(match[2].replace(/\s+["'][^"']*["']\s*$/u, ""), `visual_assets[${index}].target`);
    const segments = target.split(/[\\/]+/u);
    if (
      /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(target)
      || path.isAbsolute(target)
      || path.win32.isAbsolute(target)
      || segments.includes("..")
    ) {
      throw new Error(`Visual asset target must be a contained relative path: ${target}`);
    }
    return { alt, target };
  });
}

function pathIsWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

async function rejectVisualAssetAliases(assetRoot, candidate, target) {
  const relative = path.relative(assetRoot, candidate);
  const components = relative.split(path.sep).filter(Boolean);
  let current = assetRoot;
  for (const component of [null, ...components]) {
    if (component !== null) current = path.join(current, component);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Visual asset path must not contain symbolic links or junctions: ${target}`,
      );
    }
  }
}

async function containedVisualAsset(masterPath, target) {
  const assetRoot = path.dirname(masterPath);
  const candidate = path.resolve(assetRoot, target);
  if (!pathIsWithin(assetRoot, candidate)) {
    throw new Error(`Visual asset target must be a contained relative path: ${target}`);
  }
  await rejectVisualAssetAliases(assetRoot, candidate, target);
  const [realRoot, realCandidate] = await Promise.all([
    realpath(assetRoot),
    realpath(candidate),
  ]);
  if (!pathIsWithin(realRoot, realCandidate)) {
    throw new Error(`Visual asset resolves outside the Markdown asset root: ${target}`);
  }
  return regularFile(realCandidate, "Visual asset");
}

async function freezeVisualAssets(masterPath) {
  const markdown = await readFile(masterPath, "utf8");
  const references = extractMarkdownImageReferences(markdown);
  const seen = new Set();
  const assets = [];
  for (const reference of references) {
    const resolved = await containedVisualAsset(masterPath, reference.target);
    if (!/\.(?:png|jpe?g)$/iu.test(resolved)) {
      throw new Error(`Visual asset must be PNG or JPEG for Word delivery: ${reference.target}`);
    }
    const record = await frozenFileRecord(resolved, "Visual asset");
    const bytes = await readFile(record.path);
    const hasPngSignature = bytes.length >= 8
      && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const hasJpegSignature = bytes.length >= 3
      && bytes[0] === 0xff
      && bytes[1] === 0xd8
      && bytes[2] === 0xff;
    if (!hasPngSignature && !hasJpegSignature) {
      throw new Error(`Visual asset does not contain a valid PNG or JPEG signature: ${reference.target}`);
    }
    if (seen.has(record.path)) throw new Error(`Duplicate visual asset reference: ${reference.target}`);
    seen.add(record.path);
    assets.push({
      alt: reference.alt,
      markdown_target: reference.target,
      ...record,
    });
  }
  return assets;
}

export async function initializeRun({
  masterPath,
  claimsPath,
  sourcesPath,
  outputDirectory,
  workspaceRoot = os.tmpdir(),
} = {}) {
  const master = await frozenFileRecord(masterPath, "Evidence-backed master");
  const frozenVisualAssets = await freezeVisualAssets(master.path);
  const { absolute: sourceRegistryPath, value: sourceRegistry } = await readJson(sourcesPath, "Source registry");
  const sourceValidation = validateSourceRegistry(sourceRegistry);
  const { absolute: claimLedgerPath, value: claimLedger } = await readJson(claimsPath, "Claim ledger");
  const claimValidation = validateClaimLedger(claimLedger, sourceValidation.byId);
  const output = await regularDirectory(outputDirectory, "Output directory", { create: true });
  const root = await regularDirectory(workspaceRoot, "Workspace root", { create: true });
  const workspace = await mkdtemp(path.join(root, "company-research-report-"));
  if (process.platform !== "win32") await chmod(workspace, 0o700);
  const runId = randomUUID();
  const createdAt = now();
  const run = {
    schema_version: RUN_SCHEMA_VERSION,
    run_id: runId,
    workspace,
    output_directory: output,
    created_at: createdAt,
    updated_at: createdAt,
    status: "awaiting_content_approval",
    frozen_inputs: {
      master,
      claims: { path: claimLedgerPath, sha256: await sha256File(claimLedgerPath) },
      sources: { path: sourceRegistryPath, sha256: await sha256File(sourceRegistryPath) },
    },
    frozen_visual_assets: frozenVisualAssets,
    approved_claim_ids: claimValidation.approvedClaimIds,
    degraded_claim_ids: claimValidation.degradedClaimIds,
    excluded_claim_ids: claimValidation.excludedClaimIds,
    conflicted_claim_ids: claimValidation.conflictedClaimIds,
    delivery_status: claimValidation.deliveryStatus,
    source_quality: {
      ...sourceValidation.statistics,
      ...claimValidation.statistics,
    },
    content_quality: null,
    content_approval: null,
    delivery_approval: null,
  };
  await writeFile(path.join(workspace, MARKER_NAME), `${runId}\n`, "utf8");
  await writeJsonAtomic(path.join(workspace, RUN_STATE_NAME), run);
  return run;
}

export async function readRun(workspacePath) {
  const workspace = await regularDirectory(workspacePath, "Workflow workspace");
  const { value: run } = await readJson(path.join(workspace, RUN_STATE_NAME), "Run state");
  if (run?.schema_version !== RUN_SCHEMA_VERSION || run.workspace !== workspace || !run.run_id) {
    throw new Error(`Run state is invalid: ${workspace}`);
  }
  const markerPath = await regularFile(path.join(workspace, MARKER_NAME), "Run marker");
  const markerRunId = requiredString(await readFile(markerPath, "utf8"), "Run marker");
  if (markerRunId !== run.run_id) throw new Error(`Run marker does not match run state: ${workspace}`);
  return run;
}

async function saveRun(run) {
  run.updated_at = now();
  await writeJsonAtomic(path.join(run.workspace, RUN_STATE_NAME), run);
  return run;
}

async function verifyFrozenInputs(run) {
  for (const [name, record] of Object.entries(run.frozen_inputs)) {
    if (record.sha256 !== await sha256File(record.path)) {
      throw new Error(`Frozen ${name} changed after initialization`);
    }
  }
  for (const asset of run.frozen_visual_assets ?? []) {
    const verifiedPath = await containedVisualAsset(
      run.frozen_inputs.master.path,
      requiredString(asset.markdown_target, "Frozen visual asset Markdown target"),
    );
    if (
      path.resolve(verifiedPath) !== path.resolve(asset.path)
      || asset.sha256 !== await sha256File(verifiedPath)
    ) {
      throw new Error(`Frozen visual asset changed after initialization: ${asset.path}`);
    }
  }
}

export async function approveContent({ workspace } = {}) {
  const run = await readRun(workspace);
  if (run.status !== "awaiting_content_approval") {
    throw new Error(`Run must be awaiting_content_approval, got ${run.status}`);
  }
  await verifyFrozenInputs(run);
  const { value: sourceRegistry } = await readJson(run.frozen_inputs.sources.path, "Source registry");
  const sourceValidation = validateSourceRegistry(sourceRegistry);
  const { value: claimLedger } = await readJson(run.frozen_inputs.claims.path, "Claim ledger");
  const claimValidation = validateClaimLedger(claimLedger, sourceValidation.byId);
  const masterMarkdown = await readFile(run.frozen_inputs.master.path, "utf8");
  const contentQuality = validateReportQuality({
    markdown: masterMarkdown,
    deliveryStatus: claimValidation.deliveryStatus,
  });
  const approval = {
    schema_version: CONTENT_APPROVAL_SCHEMA_VERSION,
    run_id: run.run_id,
    status: "content_approved",
    approved_at: now(),
    frozen_inputs: run.frozen_inputs,
    frozen_visual_assets: run.frozen_visual_assets,
    delivery_status: claimValidation.deliveryStatus,
    approved_claim_ids: claimValidation.approvedClaimIds,
    degraded_claim_ids: claimValidation.degradedClaimIds,
    excluded_claim_ids: claimValidation.excludedClaimIds,
    source_quality: {
      ...sourceValidation.statistics,
      ...claimValidation.statistics,
    },
    content_quality: contentQuality,
  };
  const approvalPath = path.join(run.workspace, CONTENT_APPROVAL_NAME);
  await writeJsonAtomic(approvalPath, approval);
  run.status = "content_approved";
  run.content_approval = { path: approvalPath, sha256: await sha256File(approvalPath) };
  run.content_quality = contentQuality;
  await saveRun(run);
  return { run, approval };
}

function requireTrue(value, label) {
  if (value !== true) throw new Error(`${label} must be true`);
}

function requiredRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} is required`);
  }
  return value;
}

function zipCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function validateDocxPackage(artifact) {
  const bytes = await readFile(artifact);
  let endOffset = -1;
  const firstPossibleEnd = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= firstPossibleEnd; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      endOffset = offset;
      break;
    }
  }
  try {
    if (endOffset < 0) throw new Error("missing ZIP end record");
    const diskNumber = bytes.readUInt16LE(endOffset + 4);
    const centralDisk = bytes.readUInt16LE(endOffset + 6);
    const diskEntryCount = bytes.readUInt16LE(endOffset + 8);
    const entryCount = bytes.readUInt16LE(endOffset + 10);
    const centralSize = bytes.readUInt32LE(endOffset + 12);
    const centralOffset = bytes.readUInt32LE(endOffset + 16);
    const commentLength = bytes.readUInt16LE(endOffset + 20);
    if (
      diskNumber !== 0
      || centralDisk !== 0
      || diskEntryCount !== entryCount
      || endOffset + 22 + commentLength !== bytes.length
      || entryCount < 1
      || centralOffset + centralSize !== endOffset
    ) {
      throw new Error("invalid ZIP central directory");
    }
    const parts = new Map();
    let cursor = centralOffset;
    for (let index = 0; index < entryCount; index += 1) {
      if (cursor + 46 > endOffset || bytes.readUInt32LE(cursor) !== 0x02014b50) {
        throw new Error("invalid ZIP central entry");
      }
      const nameLength = bytes.readUInt16LE(cursor + 28);
      const extraLength = bytes.readUInt16LE(cursor + 30);
      const commentLength = bytes.readUInt16LE(cursor + 32);
      const flags = bytes.readUInt16LE(cursor + 8);
      const method = bytes.readUInt16LE(cursor + 10);
      const checksum = bytes.readUInt32LE(cursor + 16);
      const compressedSize = bytes.readUInt32LE(cursor + 20);
      const uncompressedSize = bytes.readUInt32LE(cursor + 24);
      const startDisk = bytes.readUInt16LE(cursor + 34);
      const localOffset = bytes.readUInt32LE(cursor + 42);
      const next = cursor + 46 + nameLength + extraLength + commentLength;
      if (next > endOffset) throw new Error("truncated ZIP central entry");
      const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
      if (
        startDisk !== 0
        || (flags & 1) !== 0
        || ![0, 8].includes(method)
        || localOffset + 30 > centralOffset
        || bytes.readUInt32LE(localOffset) !== 0x04034b50
      ) {
        throw new Error(`invalid ZIP entry: ${name}`);
      }
      const localNameLength = bytes.readUInt16LE(localOffset + 26);
      const localExtraLength = bytes.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString("utf8");
      if (localName !== name || dataEnd > centralOffset) throw new Error(`invalid ZIP entry data: ${name}`);
      const compressed = bytes.subarray(dataStart, dataEnd);
      const payload = method === 0 ? compressed : inflateRawSync(compressed);
      if (payload.length !== uncompressedSize || zipCrc32(payload) !== checksum) {
        throw new Error(`corrupt ZIP entry data: ${name}`);
      }
      parts.set(name, payload);
      cursor = next;
    }
    if (cursor !== centralOffset + centralSize) throw new Error("inconsistent ZIP central directory");
    for (const requiredPart of ["[Content_Types].xml", "_rels/.rels", "word/document.xml"]) {
      if (!parts.has(requiredPart)) throw new Error(`missing ${requiredPart}`);
    }
  } catch (error) {
    throw new Error(`Final artifact must be a valid DOCX package: ${error.message}`);
  }
}

async function structuralArtifactValidation(
  documentsPython,
  artifact,
  artifactHash,
  approvedMaster,
) {
  const configuredPython = requiredString(documentsPython, "Managed Documents Python");
  if (!path.isAbsolute(configuredPython)) {
    throw new Error("Managed Documents Python must be an absolute path");
  }
  let resolvedPython;
  try {
    resolvedPython = await realpath(configuredPython);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`Managed Documents Python does not exist: ${configuredPython}`);
    }
    throw error;
  }
  const pythonExecutable = await regularFile(resolvedPython, "Managed Documents Python");
  const validator = await regularFile(
    ARTIFACT_EVIDENCE_VALIDATOR,
    "Artifact structural validator",
  );
  const masterPath = await regularFile(approvedMaster?.path, "Approved Markdown master");
  if (approvedMaster?.sha256 !== await sha256File(masterPath)) {
    throw new Error("Approved Markdown master hash mismatch");
  }
  const isolatedEnvironment = { ...process.env };
  for (const key of Object.keys(isolatedEnvironment)) {
    if (/^PYTHON/iu.test(key)) delete isolatedEnvironment[key];
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(pythonExecutable, [
      "-I", validator,
      "--docx", artifact,
      "--master", masterPath,
    ], {
      encoding: "utf8",
      env: isolatedEnvironment,
      maxBuffer: 1024 * 1024,
      timeout: 180_000,
      windowsHide: true,
    }));
  } catch (error) {
    const detail = String(error?.stderr || error?.stdout || error?.message || "unknown error").trim();
    throw new Error(`DOCX structural validation failed: ${detail}`);
  }
  let result;
  try {
    result = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`DOCX structural validation returned invalid JSON: ${error.message}`);
  }
  if (
    result?.schema !== "company-research.artifact-structural-validation.v1"
    || result.status !== "passed"
    || path.resolve(result.docx?.path ?? "") !== path.resolve(artifact)
    || result.docx?.sha256 !== artifactHash
    || result.docx?.content_equivalent !== true
    || path.resolve(result.master?.path ?? "") !== path.resolve(masterPath)
    || result.master?.sha256 !== approvedMaster.sha256
  ) {
    throw new Error("DOCX structural validation returned an invalid result");
  }
  return {
    schema: result.schema,
    status: result.status,
    docx: result.docx,
    master: result.master,
  };
}

async function verifiedEvidenceBytes(recordValue, label, artifactHash) {
  const record = requiredRecord(recordValue, label);
  if (record.source_sha256 !== artifactHash) {
    throw new Error(`${label} source hash does not match final artifact`);
  }
  const evidencePath = await regularFile(record.path, label);
  const bytes = await readFile(evidencePath);
  if (record.sha256 !== createHash("sha256").update(bytes).digest("hex")) {
    throw new Error(`${label} hash mismatch`);
  }
  return { bytes, path: evidencePath, sha256: record.sha256 };
}

async function verifiedValidatorOutput(record, kind, artifactHash) {
  const label = `DOCX ${kind} validator output`;
  const { bytes } = await verifiedEvidenceBytes(record, label, artifactHash);
  let output;
  try {
    output = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
  if (
    output?.schema_version !== 1
    || output.kind !== kind
    || output.status !== "passed"
    || output.source_sha256 !== artifactHash
  ) {
    throw new Error(`${label} is not a passed, artifact-bound validation result`);
  }
  return output;
}

async function validateDocxEvidence(
  qa,
  artifact,
  artifactHash,
  documentsPython,
  approvedMaster,
) {
  await validateDocxPackage(artifact);
  const validation = requiredRecord(qa.documents_validation, "documents_validation");
  if (validation.source_sha256 !== artifactHash) {
    throw new Error("documents_validation source hash does not match final artifact");
  }
  const outputs = requiredRecord(validation.outputs, "documents_validation.outputs");
  await verifiedValidatorOutput(outputs.validate, "validate", artifactHash);
  if (outputs.issues !== undefined) {
    await verifiedValidatorOutput(outputs.issues, "issues", artifactHash);
  }
  if (outputs.outline !== undefined) {
    await verifiedValidatorOutput(outputs.outline, "outline", artifactHash);
  }
  return structuralArtifactValidation(
    documentsPython,
    artifact,
    artifactHash,
    approvedMaster,
  );
}

async function verifyContentApproval(run) {
  if (run.content_approval.sha256 !== await sha256File(run.content_approval.path)) {
    throw new Error("Content approval receipt changed after approval");
  }
  const { value: approval } = await readJson(run.content_approval.path, "Content approval receipt");
  if (
    approval?.schema_version !== CONTENT_APPROVAL_SCHEMA_VERSION
    || approval.run_id !== run.run_id
    || approval.status !== "content_approved"
  ) {
    throw new Error("Content approval receipt is invalid");
  }
  for (const name of ["master", "claims", "sources"]) {
    if (approval?.frozen_inputs?.[name]?.sha256 !== run.frozen_inputs[name].sha256) {
      throw new Error(`Content approval ${name} hash does not match the run`);
    }
  }
  const approvedVisualAssets = approval.frozen_visual_assets ?? [];
  const runVisualAssets = run.frozen_visual_assets ?? [];
  if (JSON.stringify(approvedVisualAssets) !== JSON.stringify(runVisualAssets)) {
    throw new Error("Content approval visual asset hashes do not match the run");
  }
  return approval;
}

async function validateArtifactQa({
  qa,
  qaPath,
  run,
  artifact,
  format,
  documentsPython,
}) {
  if (qa?.schema_version !== 1) throw new Error("Artifact QA schema_version must be 1");
  if (qa.format !== format) throw new Error("Artifact QA format does not match finalize format");
  if (path.resolve(qa.artifact?.path ?? "") !== artifact) throw new Error("Artifact QA path does not match final artifact");
  const artifactHash = await sha256File(artifact);
  if (qa.artifact?.sha256 !== artifactHash) throw new Error("Artifact QA hash does not match final artifact");
  if (qa.master_sha256 !== run.frozen_inputs.master.sha256) throw new Error("Artifact QA master hash is stale");
  if (qa.content_approval_sha256 !== run.content_approval.sha256) throw new Error("Artifact QA content approval hash is stale");
  requireTrue(qa.checks?.content_equivalence_passed, "checks.content_equivalence_passed");
  requireTrue(qa.checks?.citation_integrity_passed, "checks.citation_integrity_passed");
  requireTrue(qa.checks?.source_links_passed, "checks.source_links_passed");

  let structuralValidation;
  if (format === "docx") {
    structuralValidation = await validateDocxEvidence(
      qa,
      artifact,
      artifactHash,
      documentsPython,
      run.frozen_inputs.master,
    );
  }
  if (format === "html" || format === "pdf") {
    requireTrue(qa.checks?.visual_qa_passed, "checks.visual_qa_passed");
    requireTrue(qa.checks?.print_preview_passed, "checks.print_preview_passed");
    requireTrue(qa.checks?.internal_links_passed, "checks.internal_links_passed");
    if (qa.checks?.browser_console_errors !== 0) throw new Error("browser_console_errors must be 0");
    if (qa.checks?.broken_resources !== 0) throw new Error("broken_resources must be 0");
    if (qa.checks?.overflow_issues !== 0) throw new Error("overflow_issues must be 0");
  }
  if (format === "pdf") {
    const sourceHtml = await regularFile(qa.source_html?.path, "PDF source HTML");
    if (path.extname(sourceHtml).toLowerCase() !== ".html") throw new Error("PDF source_html must be an .html file");
    if (qa.source_html?.sha256 !== await sha256File(sourceHtml)) throw new Error("PDF source HTML hash mismatch");
    if (qa.source_html?.master_sha256 !== run.frozen_inputs.master.sha256) throw new Error("PDF source HTML is not bound to the frozen master");
    requireTrue(qa.checks?.pdf_page_visual_qa_passed, "checks.pdf_page_visual_qa_passed");
  }
  return { qaPath, artifactHash, structuralValidation };
}

export async function finalizeRun({
  workspace,
  artifactPath,
  format,
  qaPath,
  documentsPython,
} = {}) {
  const run = await readRun(workspace);
  if (run.status !== "content_approved") throw new Error(`Run must be content_approved, got ${run.status}`);
  await verifyFrozenInputs(run);
  await verifyContentApproval(run);
  const normalizedFormat = requiredString(format, "format").toLowerCase();
  const extensions = FORMAT_EXTENSIONS.get(normalizedFormat);
  if (!extensions) throw new Error(`Unsupported final format: ${normalizedFormat}`);
  const artifact = await regularFile(artifactPath, "Final artifact");
  if (!extensions.has(path.extname(artifact).toLowerCase())) {
    throw new Error(`Final artifact extension does not match ${normalizedFormat}`);
  }
  if (path.dirname(artifact) !== path.resolve(run.output_directory)) {
    throw new Error(`Final artifact must be directly inside ${run.output_directory}`);
  }
  const { absolute: artifactQaPath, value: qa } = await readJson(qaPath, "Artifact QA");
  const verifiedQa = await validateArtifactQa({
    qa,
    qaPath: artifactQaPath,
    run,
    artifact,
    format: normalizedFormat,
    documentsPython,
  });
  const approval = {
    schema_version: DELIVERY_APPROVAL_SCHEMA_VERSION,
    run_id: run.run_id,
    status: "artifact_approved",
    approved_at: now(),
    format: normalizedFormat,
    master: run.frozen_inputs.master,
    content_approval: run.content_approval,
    artifact: { path: artifact, sha256: verifiedQa.artifactHash },
    artifact_qa: { path: artifactQaPath, sha256: await sha256File(artifactQaPath) },
  };
  if (verifiedQa.structuralValidation) {
    approval.structural_validation = verifiedQa.structuralValidation;
  }
  const approvalPath = path.join(run.workspace, DELIVERY_APPROVAL_NAME);
  await writeJsonAtomic(approvalPath, approval);
  run.status = "artifact_approved";
  run.delivery_approval = { path: approvalPath, sha256: await sha256File(approvalPath) };
  await saveRun(run);
  return { run, approval };
}

function parseArguments(argv) {
  const [command, ...tokens] = argv;
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
    const value = tokens[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    options[key] = value;
    index += 1;
  }
  return { command, options };
}

async function main(argv) {
  const { command, options } = parseArguments(argv);
  if (command === "init") {
    if ("reportDepth" in options) {
      throw new Error("--report-depth is retired; every formal company research report uses one institutional standard");
    }
    return initializeRun({
      masterPath: options.master,
      claimsPath: options.claims,
      sourcesPath: options.sources,
      outputDirectory: options.outputDir,
      workspaceRoot: options.workspaceRoot,
    });
  }
  if (command === "approve-content") {
    return approveContent({ workspace: options.workspace });
  }
  if (command === "finalize") {
    return finalizeRun({
      workspace: options.workspace,
      artifactPath: options.artifact,
      format: options.format,
      qaPath: options.qa,
      documentsPython: options.documentsPython,
    });
  }
  if (command === "status") return readRun(options.workspace);
  throw new Error("Usage: workflow.mjs <init|approve-content|finalize|status> [options]");
}

const isDirectExecution = process.argv[1]
  && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isDirectExecution) {
  main(process.argv.slice(2))
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
}
