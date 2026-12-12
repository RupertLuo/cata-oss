import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { regularFile, sameFingerprint } from "./file-integrity.mjs";

const TRUSTED_MARKER = /^<!--\s*(T\d{4,})\s*-->$/u;
const SOURCE_MARKER = /^<!--\s*source:(T\d{4,}(?:,T\d{4,})*)\s*-->$/u;
const REMOVAL_ROW = /^-\s+(T\d{4,})\s+\|\s+(\S+)\s*$/u;
const INTERNAL_MARKER = /<!--\s*(?:T\d{4,}|source:T\d{4,})/u;
const ALLOWED_REMOVAL_REASONS = Object.freeze(new Set([
  "greeting",
  "device_coordination",
  "stutter",
  "filler",
  "mechanical_repeat",
]));

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(label + " is not valid JSON: " + error.message);
  }
}

function rawBlocks(markdown) {
  return markdown
    .normalize("NFC")
    .replace(/\r\n?/gu, "\n")
    .split(/\n\s*\n/gu)
    .map((block) => block.trim())
    .filter(Boolean);
}

function sourceIdSort(left, right) {
  return Number(left.slice(1)) - Number(right.slice(1));
}

function uniqueSorted(ids) {
  return [...new Set(ids)].sort(sourceIdSort);
}

function parseTrustedTranscript(markdown) {
  const ids = [];
  const errors = [];
  const seen = new Set();
  const blocks = rawBlocks(markdown);

  if (blocks.length === 0) errors.push("Trusted transcript is empty");
  for (const [index, block] of blocks.entries()) {
    const [marker, ...contentLines] = block.split("\n");
    const match = marker.match(TRUSTED_MARKER);
    if (!match || contentLines.join("\n").trim() === "") {
      errors.push("Invalid trusted transcript block " + (index + 1));
      continue;
    }
    const id = match[1];
    if (seen.has(id)) errors.push("Duplicate trusted transcript ID: " + id);
    seen.add(id);
    ids.push(id);
    const expected = "T" + String(index + 1).padStart(4, "0");
    if (id !== expected) {
      errors.push(
        "Trusted transcript IDs must be contiguous: expected "
        + expected
        + ", found "
        + id,
      );
    }
  }
  return { ids, errors };
}

function sourceUnitId(index) {
  return "S" + String(index + 1).padStart(4, "0");
}

function validateSourceUnits(sourceText, document) {
  const errors = [];
  const characters = Array.from(sourceText);
  const units = Array.isArray(document?.units) ? document.units : [];
  const ids = [];
  let cursor = 0;

  if (document?.schema_version !== 1) {
    errors.push("Source units schema_version must be 1");
  }
  if (document?.unit !== "unicode_code_point") {
    errors.push("Source units must use unicode_code_point");
  }
  if (document?.source_length !== characters.length) {
    errors.push("Source units length does not match copied source text");
  }
  if (units.length === 0) errors.push("Source units are empty");

  for (const [index, unit] of units.entries()) {
    const expectedId = sourceUnitId(index);
    const id = unit?.id;
    ids.push(id);
    if (id !== expectedId) {
      errors.push(
        "Source unit IDs must be contiguous: expected "
        + expectedId
        + ", found "
        + id,
      );
    }
    if (
      !Number.isInteger(unit?.start)
      || !Number.isInteger(unit?.end)
      || unit.start < 0
      || unit.end <= unit.start
    ) {
      errors.push("Invalid source unit range: " + (id ?? expectedId));
      continue;
    }
    if (unit.start !== cursor) {
      errors.push("Source unit ranges must be contiguous at " + (id ?? expectedId));
    }
    const expectedText = characters.slice(unit.start, unit.end).join("");
    if (unit.text !== expectedText) {
      errors.push("Source unit text does not match copied source text: " + (id ?? expectedId));
    }
    cursor = unit.end;
  }
  if (cursor !== characters.length) {
    errors.push("Source units stop at " + cursor + ", expected " + characters.length);
  }
  return { characters, ids, errors };
}

async function verifySourceCoverage({
  sourceTextPath,
  sourceUnitsPath,
  sourceCoveragePath,
  trustedTranscriptPath,
}) {
  await regularFile(path.resolve(sourceTextPath), "Copied source text");
  await regularFile(path.resolve(sourceUnitsPath), "Source units");
  await regularFile(path.resolve(sourceCoveragePath), "Source coverage");
  await regularFile(path.resolve(trustedTranscriptPath), "Trusted transcript");

  const sourceText = await readFile(path.resolve(sourceTextPath), "utf8");
  const sourceUnits = parseJson(
    await readFile(path.resolve(sourceUnitsPath), "utf8"),
    "Source units",
  );
  const sourceCoverage = parseJson(
    await readFile(path.resolve(sourceCoveragePath), "utf8"),
    "Source coverage",
  );
  const trusted = parseTrustedTranscript(
    await readFile(path.resolve(trustedTranscriptPath), "utf8"),
  );
  const validated = validateSourceUnits(sourceText, sourceUnits);
  const errors = [...validated.errors, ...trusted.errors];
  const sourceUnitSet = new Set(validated.ids);
  const trustedSet = new Set(trusted.ids);
  const seenUnits = new Set();
  const duplicateUnits = new Set();
  const unknownUnits = new Set();
  const coveredUnits = new Set();
  const mappedTrusted = new Set();
  const unknownTrusted = new Set();
  const coverageRows = Array.isArray(sourceCoverage?.units)
    ? sourceCoverage.units
    : [];

  if (sourceCoverage?.schema_version !== 1) {
    errors.push("Source coverage schema_version must be 1");
  }
  if (!Array.isArray(sourceCoverage?.units)) {
    errors.push("Source coverage units must be an array");
  }

  for (const [index, row] of coverageRows.entries()) {
    const sourceId = row?.source_id;
    if (typeof sourceId !== "string") {
      errors.push("Invalid source coverage row " + (index + 1));
      continue;
    }
    if (seenUnits.has(sourceId)) duplicateUnits.add(sourceId);
    seenUnits.add(sourceId);
    if (!sourceUnitSet.has(sourceId)) unknownUnits.add(sourceId);
    if (!Array.isArray(row.trusted_ids) || row.trusted_ids.length === 0) {
      errors.push("Source unit has no trusted transcript destination: " + sourceId);
      continue;
    }
    coveredUnits.add(sourceId);
    const rowTrusted = new Set();
    for (const trustedId of row.trusted_ids) {
      if (rowTrusted.has(trustedId)) {
        errors.push("Duplicate trusted ID in source coverage row " + sourceId + ": " + trustedId);
      }
      rowTrusted.add(trustedId);
      mappedTrusted.add(trustedId);
      if (!trustedSet.has(trustedId)) unknownTrusted.add(trustedId);
    }
  }

  const missingUnits = validated.ids.filter((id) => !seenUnits.has(id));
  const unmappedTrusted = trusted.ids.filter((id) => !mappedTrusted.has(id));
  if (missingUnits.length > 0) {
    errors.push("Unaccounted source units: " + missingUnits.join(", "));
  }
  if (duplicateUnits.size > 0) {
    errors.push("Duplicate source coverage units: " + [...duplicateUnits].join(", "));
  }
  if (unknownUnits.size > 0) {
    errors.push("Unknown source coverage units: " + [...unknownUnits].join(", "));
  }
  if (unmappedTrusted.length > 0) {
    errors.push("Trusted IDs without source units: " + unmappedTrusted.join(", "));
  }
  if (unknownTrusted.size > 0) {
    errors.push("Unknown trusted IDs in source coverage: " + [...unknownTrusted].join(", "));
  }

  return {
    passed: errors.length === 0,
    source_length: validated.characters.length,
    source_unit_ids: validated.ids,
    covered_unit_ids: validated.ids.filter((id) => coveredUnits.has(id)),
    missing_unit_ids: missingUnits,
    duplicate_unit_ids: [...duplicateUnits].sort(),
    unknown_unit_ids: [...unknownUnits].sort(),
    unmapped_trusted_ids: unmappedTrusted,
    unknown_trusted_ids: [...unknownTrusted].sort(sourceIdSort),
    errors,
  };
}

function parseFrozenBody(markdown) {
  const ids = [];
  const errors = [];
  for (const [index, block] of rawBlocks(markdown).entries()) {
    const [marker, ...contentLines] = block.split("\n");
    const match = marker.match(SOURCE_MARKER);
    const content = contentLines.join("\n").trim();
    if (!match || content === "") {
      errors.push("Invalid frozen body block " + (index + 1));
      continue;
    }
    const lines = content.split("\n");
    if (lines.some((line, lineIndex) => (
      /^ {0,3}#{1,6}(?:[ \t]+|$)/u.test(line)
      || (
        lineIndex > 0
        && /^[ \t]{0,3}(?:=+|-+)[ \t]*$/u.test(line)
        && lines[lineIndex - 1].trim() !== ""
      )
    ))) {
      errors.push("Frozen body content must not use Markdown heading syntax at block " + (index + 1));
    }
    ids.push(...match[1].split(","));
  }
  for (let index = 1; index < ids.length; index += 1) {
    if (sourceIdSort(ids[index - 1], ids[index]) > 0) {
      errors.push(
        "Frozen source IDs must preserve transcript order: "
        + ids[index - 1]
        + " before "
        + ids[index],
      );
      break;
    }
  }
  return { ids, errors };
}

function parseRemovedNoise(markdown) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  const lines = markdown.normalize("NFC").split("\n");
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line === "" || /^#{1,6}\s+\S/u.test(line)) continue;
    const match = line.match(REMOVAL_ROW);
    if (!match) {
      errors.push("Invalid removal review row " + (index + 1));
      continue;
    }
    const [, id, reason] = match;
    if (seen.has(id)) errors.push("Duplicate removed source ID: " + id);
    seen.add(id);
    entries.push({ id, reason });
  }
  return { entries, errors };
}

async function verifyDetailedCoverage({
  trustedTranscriptPath,
  frozenBodyPath,
  removedNoisePath,
  detailedDraftPath,
}) {
  await regularFile(path.resolve(trustedTranscriptPath), "Trusted transcript");
  await regularFile(path.resolve(frozenBodyPath), "Frozen body");
  await regularFile(path.resolve(removedNoisePath), "Removed-noise review");
  await regularFile(path.resolve(detailedDraftPath), "Detailed draft");

  const trusted = parseTrustedTranscript(
    await readFile(path.resolve(trustedTranscriptPath), "utf8"),
  );
  const frozen = parseFrozenBody(
    await readFile(path.resolve(frozenBodyPath), "utf8"),
  );
  const removed = parseRemovedNoise(
    await readFile(path.resolve(removedNoisePath), "utf8"),
  );
  const detailedDraft = await readFile(path.resolve(detailedDraftPath), "utf8");

  const trustedSet = new Set(trusted.ids);
  const retainedSet = new Set(frozen.ids);
  const removedSet = new Set(removed.entries.map(({ id }) => id));
  const retainedIds = uniqueSorted(frozen.ids);
  const removedIds = uniqueSorted(removed.entries.map(({ id }) => id));
  const missingIds = uniqueSorted(
    trusted.ids.filter((id) => !retainedSet.has(id) && !removedSet.has(id)),
  );
  const unknownIds = uniqueSorted(
    [...retainedIds, ...removedIds].filter((id) => !trustedSet.has(id)),
  );
  const overlapIds = uniqueSorted(
    retainedIds.filter((id) => trustedSet.has(id) && removedSet.has(id)),
  );
  const invalidReasons = removed.entries
    .filter(({ reason }) => !ALLOWED_REMOVAL_REASONS.has(reason));
  const leakedMarkers = INTERNAL_MARKER.test(detailedDraft);
  const errors = [...trusted.errors, ...frozen.errors, ...removed.errors];

  if (missingIds.length > 0) errors.push("Unaccounted trusted IDs: " + missingIds.join(", "));
  if (unknownIds.length > 0) errors.push("Unknown source IDs: " + unknownIds.join(", "));
  if (overlapIds.length > 0) errors.push("Retained and removed IDs overlap: " + overlapIds.join(", "));
  if (invalidReasons.length > 0) errors.push("Removal review contains invalid reasons");
  if (leakedMarkers) errors.push("Detailed draft contains internal coverage markers");

  return {
    passed: errors.length === 0,
    trusted_ids: trusted.ids,
    retained_ids: retainedIds,
    removed_ids: removedIds,
    missing_ids: missingIds,
    unknown_ids: unknownIds,
    overlap_ids: overlapIds,
    invalid_reasons: invalidReasons,
    leaked_markers: leakedMarkers,
    errors,
  };
}

function normalizedBodyBlocks(markdown, { stripSourceMarkers = false } = {}) {
  return markdown
    .normalize("NFC")
    .split(/\n\s*\n/gu)
    .map((block) => stripSourceMarkers
      ? block.split("\n").filter((line) => !SOURCE_MARKER.test(line.trim())).join("\n").trim()
      : block.trim())
    .filter(Boolean)
    .filter((block) => !/^#{1,2}\s+\S/u.test(block))
    .map((block) => block.replace(/\s+/gu, " "));
}

function multisetDifference(left, right) {
  const remaining = new Map();
  for (const item of right) remaining.set(item, (remaining.get(item) ?? 0) + 1);
  const difference = [];
  for (const item of left) {
    const count = remaining.get(item) ?? 0;
    if (count > 0) {
      remaining.set(item, count - 1);
    } else {
      difference.push(item);
    }
  }
  return difference.sort();
}

async function compareFrozenParagraphs({ frozenPath, sectionedPath }) {
  await regularFile(path.resolve(frozenPath), "Frozen body");
  await regularFile(path.resolve(sectionedPath), "Sectioned body");
  const frozen = normalizedBodyBlocks(await readFile(path.resolve(frozenPath), "utf8"));
  const sectioned = normalizedBodyBlocks(await readFile(path.resolve(sectionedPath), "utf8"));
  const missing = multisetDifference(frozen, sectioned);
  const unexpected = multisetDifference(sectioned, frozen);
  return {
    passed: missing.length === 0 && unexpected.length === 0,
    frozen_count: frozen.length,
    sectioned_count: sectioned.length,
    missing,
    unexpected,
    errors: [
      ...missing.map((item) => "Missing frozen paragraph: " + item),
      ...unexpected.map((item) => "Unexpected sectioned paragraph: " + item),
    ],
  };
}

async function verifyDetailedProjection({ sectionedPath, detailedPath }) {
  await regularFile(path.resolve(sectionedPath), "Sectioned body");
  await regularFile(path.resolve(detailedPath), "Detailed draft");
  const sectioned = normalizedBodyBlocks(
    await readFile(path.resolve(sectionedPath), "utf8"),
    { stripSourceMarkers: true },
  );
  const detailed = normalizedBodyBlocks(await readFile(path.resolve(detailedPath), "utf8"));
  const missing = [];
  let detailedIndex = 0;
  for (const block of sectioned) {
    const foundAt = detailed.indexOf(block, detailedIndex);
    if (foundAt === -1) missing.push(block);
    else detailedIndex = foundAt + 1;
  }
  return {
    passed: missing.length === 0,
    errors: missing.map((block) => "Detailed draft is missing sectioned content: " + block),
  };
}

function expectedFilename(run, mode) {
  if (mode === "detailed") {
    return "【会议纪要·详细版】" + run.source_stem + ".docx";
  }
  if (mode === "brief") {
    return "【会议纪要·精简版】" + run.source_stem + ".docx";
  }
  return "【会议纪要·脱敏版】会议纪要.docx";
}

async function verifySelectedDeliverables({ run, deliverables = {} }) {
  const errors = [];
  const files = {};
  const selected = run?.selected_outputs ?? [];

  for (const mode of Object.keys(deliverables)) {
    if (!selected.includes(mode)) {
      errors.push("Unselected delivery mode: " + mode);
    }
  }

  for (const mode of selected) {
    const pathname = deliverables[mode];
    if (!pathname) {
      errors.push("Missing selected delivery mode: " + mode);
      continue;
    }
    const configuredDirectory = run?.output_directories?.[mode];
    if (!configuredDirectory) {
      errors.push("Missing configured output directory for selected mode: " + mode);
      continue;
    }
    const outputDirectory = path.resolve(configuredDirectory);
    const absolute = path.resolve(pathname);
    files[mode] = absolute;
    if (path.dirname(absolute) !== outputDirectory) {
      errors.push(
        "Delivery file must be directly inside the configured "
        + mode
        + " output directory: "
        + absolute,
      );
      continue;
    }
    if (path.extname(absolute).toLowerCase() !== ".docx") {
      errors.push("Delivery file must use the .docx extension: " + absolute);
    }
    try {
      const stat = await regularFile(absolute, "Delivery file " + mode);
      if (stat.size === 0) {
        errors.push("Delivery file must not be empty: " + absolute);
      }
      const realOutput = await realpath(outputDirectory);
      const realFile = await realpath(absolute);
      if (path.dirname(realFile) !== realOutput) {
        errors.push(
          "Delivery file must be directly inside the configured "
          + mode
          + " output directory: "
          + absolute,
        );
      }
    } catch (error) {
      errors.push(error.message);
    }

    const filename = path.basename(absolute);
    const exact = expectedFilename(run, mode);
    if (filename !== exact) {
      errors.push("Invalid " + mode + " filename: expected " + exact);
    }
  }

  return {
    passed: errors.length === 0,
    selected_modes: selected,
    files,
    errors,
  };
}

function validatePreparedSource(run, artifacts) {
  const errors = [];
  if (!run.source_provenance) return ["Source artifacts have not been prepared"];
  if (!sameFingerprint(run.source_provenance.source_text, artifacts.source_text)) {
    errors.push("source_text does not match prepared source text");
  }
  if (!sameFingerprint(run.source_provenance.source_units, artifacts.source_units)) {
    errors.push("source_units does not match prepared source units");
  }
  if (
    artifacts.source_coverage
    && path.resolve(artifacts.source_coverage.path)
      !== path.resolve(run.source_provenance.source_coverage_path)
  ) {
    errors.push("source_coverage path does not match the prepared coverage file");
  }
  return errors;
}

export async function validateAttemptArtifacts({ run, phase, artifacts }) {
  const errors = [];
  try {
    if (phase === "transcript") {
      errors.push(...validatePreparedSource(run, artifacts));
      if (errors.length === 0) {
        const report = await verifySourceCoverage({
          sourceTextPath: artifacts.source_text.path,
          sourceUnitsPath: artifacts.source_units.path,
          sourceCoveragePath: artifacts.source_coverage.path,
          trustedTranscriptPath: artifacts.trusted_transcript.path,
        });
        errors.push(...report.errors);
      }
    } else if (phase === "detailed") {
      const coverage = await verifyDetailedCoverage({
        trustedTranscriptPath: run.phases.transcript.artifacts.trusted_transcript.path,
        frozenBodyPath: artifacts.frozen_body.path,
        removedNoisePath: artifacts.removed_noise.path,
        detailedDraftPath: artifacts.detailed_draft.path,
      });
      errors.push(...coverage.errors);
      const frozen = await compareFrozenParagraphs({
        frozenPath: artifacts.frozen_body.path,
        sectionedPath: artifacts.sectioned_body.path,
      });
      errors.push(...frozen.errors);
      const projection = await verifyDetailedProjection({
        sectionedPath: artifacts.sectioned_body.path,
        detailedPath: artifacts.detailed_draft.path,
      });
      errors.push(...projection.errors);
    } else if (phase === "delivery") {
      const deliverables = Object.fromEntries(
        Object.entries(artifacts).map(([role, record]) => [role, record.path]),
      );
      const report = await verifySelectedDeliverables({ run, deliverables });
      errors.push(...report.errors);
    } else if (phase !== "derived") {
      errors.push("Unknown workflow phase: " + phase);
    }
  } catch (error) {
    errors.push(error.message);
  }
  return {
    passed: errors.length === 0,
    errors,
  };
}
