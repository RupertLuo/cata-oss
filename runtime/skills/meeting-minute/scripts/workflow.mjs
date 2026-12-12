#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fileFingerprint, regularFile, sameFingerprint } from "./file-integrity.mjs";
import { validateAttemptArtifacts } from "./validators.mjs";

const PHASE_ORDER = Object.freeze(["transcript", "detailed", "derived", "delivery"]);

const MODE_ORDER = Object.freeze(["detailed", "brief", "redacted"]);
const MANIFEST_NAME = "run-state.json";
const MARKER_NAME = ".meeting-minute-run";
const SOURCE_UNIT_SIZE = 2_000;
const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_ARTIFACT_ROLES = Object.freeze({
  transcript: ["source_text", "source_units", "source_coverage", "trusted_transcript", "research_notes"],
  detailed: ["frozen_body", "sectioned_body", "detailed_draft", "removed_noise"],
});
const INTERNAL_ARTIFACT_FILES = Object.freeze({
  source_text: "source-text.txt",
  source_units: "source-units.json",
  source_coverage: "source-coverage.json",
  trusted_transcript: "trusted-transcript.md",
  research_notes: "research-notes.md",
  frozen_body: "frozen-body.md",
  sectioned_body: "sectioned-body.md",
  detailed_draft: "detailed.md",
  removed_noise: "removed-noise.md",
  brief_draft: "brief.md",
  redacted_draft: "redacted.md",
});
const RULE_FILES = Object.freeze([
  // Private hosts materialize attachments; SKILL.md may exist only in agent context.
  "references/review-workflow.md", "references/transcript-and-content.md", "references/research.md", "references/output-format.md",
]);
const COMMAND_OPTIONS = Object.freeze({
  init: new Set(["input", "workspace-root", "outputs", "detailed-output-dir", "brief-output-dir", "redacted-output-dir"]), begin: new Set(["workspace", "phase"]),
  "prepare-source": new Set(["workspace", "text", "extracted"]), "stage-attempt": new Set(["workspace"]),
  "complete-review": new Set(["workspace", "review", "result", "findings"]), block: new Set(["workspace", "reason"]),
  resume: new Set(["workspace", "phase"]), status: new Set(["workspace"]), cleanup: new Set(["workspace"]), abandon: new Set(["workspace"]), help: new Set(), "--help": new Set(),
});

function emptyPhase() {
  return { status: "pending", block_reason: null, artifacts: {}, check: null };
}

async function writeJsonAtomic(filePath, value) {
  const temporary = filePath + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(temporary, filePath);
}

async function regularDirectory(pathname, label, { create = false } = {}) {
  const absolute = path.resolve(pathname);
  if (create) await mkdir(absolute, { recursive: true });
  let stat;
  try {
    stat = await lstat(absolute);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(label + " does not exist: " + absolute);
    }
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(label + " must be a regular non-symlink directory: " + absolute);
  }
  return absolute;
}

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function assertKnownPhase(phase) {
  if (!PHASE_ORDER.includes(phase)) throw new Error("Unknown workflow phase: " + phase);
}

function normalizeOutputModes(value) {
  if (value == null || value === "" || (Array.isArray(value) && value.length === 0)) {
    return ["detailed"];
  }
  const tokens = Array.isArray(value) ? value.map(String) : String(value).split(",");
  const modes = tokens.map((token) => token.trim());
  if (modes.some((mode) => !MODE_ORDER.includes(mode))) {
    throw new Error("Outputs must use canonical modes: detailed,brief,redacted");
  }
  if (new Set(modes).size !== modes.length) {
    throw new Error("Outputs must not contain duplicate canonical modes");
  }
  return MODE_ORDER.filter((mode) => modes.includes(mode));
}

function requiredInternalModes(selectedModes) {
  const selected = normalizeOutputModes(selectedModes);
  if (selected.includes("redacted")) return [...MODE_ORDER];
  return selected;
}

function requiredArtifactRoles(run, phase) {
  // Persisted prerequisites keep existing v6 runs on their original content chain.
  if (phase === "detailed" && !run.required_internal_outputs.includes("detailed")) return [];
  if (phase === "transcript" || phase === "detailed") {
    return [...INTERNAL_ARTIFACT_ROLES[phase]];
  }
  if (phase === "derived") {
    return run.required_internal_outputs.filter((mode) => mode !== "detailed")
      .map((mode) => mode + "_draft")
      .filter((role) => !run.phases.derived.artifacts[role]).slice(0, 1);
  }
  return [...run.selected_outputs];
}

function deliveryFilename(run, mode) {
  if (mode === "detailed") return "【会议纪要·详细版】" + run.source_stem + ".docx";
  if (mode === "brief") return "【会议纪要·精简版】" + run.source_stem + ".docx";
  return "【会议纪要·脱敏版】会议纪要.docx";
}

function artifactPaths(run, phase) {
  return Object.fromEntries(requiredArtifactRoles(run, phase).map((role) => [
    role,
    phase === "delivery"
      ? path.join(run.output_directories[role], deliveryFilename(run, role))
      : path.join(run.workspace, INTERNAL_ARTIFACT_FILES[role]),
  ]));
}

async function resolveOutputDirectories({
  selectedOutputs,
  defaultDirectory,
  detailedOutputDir,
  briefOutputDir,
  redactedOutputDir,
}) {
  const requested = {
    detailed: detailedOutputDir,
    brief: briefOutputDir,
    redacted: redactedOutputDir,
  };
  const outputDirectories = {};
  for (const mode of selectedOutputs) {
    const explicit = requested[mode];
    const directory = path.resolve(explicit ?? defaultDirectory);
    if (explicit) await mkdir(directory, { recursive: true });
    outputDirectories[mode] = directory;
  }
  return outputDirectories;
}

async function requireAttachments() {
  for (const relative of RULE_FILES) {
    await readFile(path.join(SKILL_ROOT, relative));
  }
}

async function initializeRun({
  inputPath,
  workspaceRoot,
  requestedModes,
  detailedOutputDir,
  briefOutputDir,
  redactedOutputDir,
} = {}) {
  if (!inputPath) throw new Error("inputPath is required");

  const absoluteInput = path.resolve(inputPath);
  const inputFingerprint = await fileFingerprint(absoluteInput, "Input file");
  const defaultOutputDirectory = await regularDirectory(
    path.dirname(absoluteInput),
    "Input directory",
  );
  const absoluteRoot = workspaceRoot
    ? await regularDirectory(workspaceRoot, "Workspace root", { create: true })
    : os.tmpdir();
  const selectedOutputs = normalizeOutputModes(requestedModes);
  const outputDirectories = await resolveOutputDirectories({
    selectedOutputs,
    defaultDirectory: defaultOutputDirectory,
    detailedOutputDir,
    briefOutputDir,
    redactedOutputDir,
  });
  await requireAttachments();
  const workspace = await mkdtemp(path.join(absoluteRoot, "meeting-minute-"));
  if (process.platform !== "win32") await chmod(workspace, 0o700);
  const runId = randomUUID();
  const manifestPath = path.join(workspace, MANIFEST_NAME);
  const run = {
    schema_version: 6,
    run_id: runId,
    workspace,
    manifest_path: manifestPath,
    input_path: absoluteInput,
    input_fingerprint: inputFingerprint,
    source_stem: path.basename(absoluteInput, path.extname(absoluteInput)),
    source_provenance: null,
    output_directories: outputDirectories,
    selected_outputs: selectedOutputs,
    required_internal_outputs: requiredInternalModes(selectedOutputs),
    workspace_owned: true,
    phases: Object.fromEntries(PHASE_ORDER.map((phase) => [phase, emptyPhase()])),
  };

  await writeFile(path.join(workspace, MARKER_NAME), runId + "\n", "utf8");
  await writeJsonAtomic(manifestPath, run);
  return run;
}

async function readRunDocument(workspace) {
  const absoluteWorkspace = path.resolve(workspace);
  const manifestPath = path.join(absoluteWorkspace, MANIFEST_NAME);
  await regularDirectory(absoluteWorkspace, "Run workspace");
  await regularFile(manifestPath, "Run manifest");
  let run;
  try {
    run = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("Run manifest does not exist: " + manifestPath);
    }
    throw new Error("Unable to read run manifest " + manifestPath + ": " + error.message);
  }
  return { absoluteWorkspace, manifestPath, run };
}

async function readRun(workspace) {
  const { absoluteWorkspace, manifestPath, run } = await readRunDocument(workspace);
  if (
    run?.schema_version !== 6
    || !run.run_id
    || run.workspace !== absoluteWorkspace
    || run.manifest_path !== manifestPath
    || !run.input_fingerprint?.sha256
    || !run.phases
    || PHASE_ORDER.some((phase) => !run.phases[phase])
  ) {
    throw new Error("Run manifest is invalid: " + manifestPath);
  }
  await regularFile(path.join(absoluteWorkspace, MARKER_NAME), "Ownership marker");
  if (run.workspace_owned !== true || (await readFile(path.join(absoluteWorkspace, MARKER_NAME), "utf8")).trim() !== run.run_id) {
    throw new Error("Workspace ownership marker does not match the run manifest");
  }
  return run;
}

async function readOwnedRunForAbandon(workspace) {
  const { absoluteWorkspace, manifestPath, run } = await readRunDocument(workspace);
  if (
    ![2, 3, 4, 5, 6].includes(run?.schema_version)
    || !run.run_id
    || run.workspace !== absoluteWorkspace
    || run.manifest_path !== manifestPath
    || run.workspace_owned !== true
  ) {
    throw new Error("Run manifest does not safely identify an owned workspace: " + manifestPath);
  }
  return run;
}

async function saveRun(workspace, run) {
  await writeJsonAtomic(path.join(path.resolve(workspace), MANIFEST_NAME), run);
  return run;
}

function previousPhases(phase) { return PHASE_ORDER.slice(0, PHASE_ORDER.indexOf(phase)); }

async function completedPhaseFresh(run, phase) {
  const current = run.phases[phase];
  if (current.status !== "complete") return { passed: true, errors: [] };
  if (current.check?.status !== "passed") {
    return { passed: false, errors: ["Completed phase has no passed review"] };
  }
  return artifactsFresh(current.artifacts, "Completed");
}

// Fingerprints stay internal: changed bytes invalidate the review of those bytes.
async function artifactsFresh(artifacts, label) {
  const errors = [];
  for (const [role, expected] of Object.entries(artifacts)) {
    try {
      const actual = await fileFingerprint(expected.path, label + " artifact " + role);
      if (!sameFingerprint(expected, actual)) {
        errors.push(label + " artifact changed: " + role);
      }
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { passed: errors.length === 0, errors };
}

async function assertPrerequisitesCompleteAndFresh(run, phase) {
  await assertInputFresh(run);
  for (const previous of previousPhases(phase)) {
    if (run.phases[previous].status !== "complete") {
      throw new Error("Previous phase " + previous + " is not complete");
    }
    const freshness = await completedPhaseFresh(run, previous);
    if (!freshness.passed) {
      throw new Error(
        "Completed phase "
        + previous
        + " is stale; resume this run to invalidate dependent checks: "
        + freshness.errors.join("; "),
      );
    }
  }
  const freshness = await artifactsFresh(run.phases[phase].artifacts, "Approved");
  if (!freshness.passed) throw new Error("Approved draft is stale; resume this run: " + freshness.errors.join("; "));
}

async function beginPhase({ workspace, phase }) {
  assertKnownPhase(phase);
  const run = await readRun(workspace);
  await assertPrerequisitesCompleteAndFresh(run, phase);
  const current = run.phases[phase];
  if (current.status !== "pending") {
    throw new Error("Phase " + phase + " cannot begin from status " + current.status);
  }

  if (requiredArtifactRoles(run, phase).length === 0) {
    current.status = "complete";
    current.check = { status: "passed" };
  } else {
    current.status = "in_progress";
  }
  return saveRun(workspace, run);
}

function sourceUnitId(index) {
  return "S" + String(index + 1).padStart(4, "0");
}

async function prepareSourceArtifacts({
  workspace,
  textPath,
  extracted = false,
}) {
  const absoluteWorkspace = path.resolve(workspace);
  const run = await readRun(absoluteWorkspace);
  if (run.phases.transcript.status !== "in_progress") {
    throw new Error("Source preparation requires transcript phase in_progress");
  }
  if (run.source_provenance) {
    throw new Error("Source artifacts have already been prepared for this run");
  }

  const currentInput = await fileFingerprint(run.input_path, "Input file");
  if (!sameFingerprint(run.input_fingerprint, currentInput)) {
    throw new Error("Input file changed after run initialization");
  }

  const absoluteTextPath = path.resolve(textPath);
  await regularFile(absoluteTextPath, "Source text");
  if (extracted) {
    if (!isInside(absoluteWorkspace, absoluteTextPath)) {
      throw new Error("Extracted source text must be inside the run workspace");
    }
  } else {
    const realInput = await realpath(run.input_path);
    const realText = await realpath(absoluteTextPath);
    if (realInput !== realText) {
      throw new Error("Direct source text must be the initialized input file");
    }
  }

  const bytes = await readFile(absoluteTextPath);
  let sourceText;
  try {
    sourceText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("Source text must be valid UTF-8: " + absoluteTextPath);
  }
  if (sourceText.trim() === "") throw new Error("Source text is empty");

  const characters = Array.from(sourceText);
  const units = [];
  for (let start = 0, index = 0; start < characters.length; index += 1) {
    const end = Math.min(start + SOURCE_UNIT_SIZE, characters.length);
    units.push({
      id: sourceUnitId(index),
      start,
      end,
      text: characters.slice(start, end).join(""),
    });
    start = end;
  }

  const sourceTextPath = path.join(absoluteWorkspace, "source-text.txt");
  const sourceUnitsPath = path.join(absoluteWorkspace, "source-units.json");
  const sourceCoveragePath = path.join(absoluteWorkspace, "source-coverage.json");
  // Recovery may overwrite partial source files; never follow a link into user material.
  for (const target of [sourceTextPath, sourceUnitsPath, sourceCoveragePath]) {
    try {
      const stat = await lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new Error("Source output must be an unlinked regular file: " + target);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  await writeFile(sourceTextPath, sourceText, "utf8");
  await writeJsonAtomic(sourceUnitsPath, {
    schema_version: 1,
    unit: "unicode_code_point",
    source_length: characters.length,
    units,
  });
  await writeJsonAtomic(sourceCoveragePath, {
    schema_version: 1,
    units: units.map(({ id }) => ({ source_id: id, trusted_ids: [] })),
  });

  run.source_provenance = {
    mode: extracted ? "extracted" : "direct",
    source_text: await fileFingerprint(sourceTextPath, "Copied source text"),
    source_units: await fileFingerprint(sourceUnitsPath, "Source units"),
    source_coverage_path: sourceCoveragePath,
  };
  await saveRun(absoluteWorkspace, run);
  return {
    source_text: sourceTextPath,
    source_units: sourceUnitsPath,
    source_coverage: sourceCoveragePath,
  };
}

async function collectArtifactRecords(run, phase) {
  const records = {};
  const errors = [];
  for (const [role, absolute] of Object.entries(artifactPaths(run, phase))) {
    try {
      records[role] = await fileFingerprint(absolute, "Artifact " + role);
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { records, errors };
}

async function stageAttempt({ workspace }) {
  const run = await readRun(workspace);
  const phase = PHASE_ORDER.find((name) => run.phases[name].status === "in_progress");
  if (!phase) throw new Error("No in-progress phase has artifacts to stage");
  await assertPrerequisitesCompleteAndFresh(run, phase);
  const current = run.phases[phase];
  if (current.check?.status === "awaiting_validation") {
    throw new Error("The current review is still awaiting validation");
  }
  const collected = await collectArtifactRecords(run, phase);
  const report = collected.errors.length
    ? { errors: collected.errors }
    : await validateAttemptArtifacts({ run, phase, artifacts: collected.records });
  current.check = {
    status: report.errors.length ? "failed" : "awaiting_validation",
    review: report.errors.length ? null : randomUUID(),
    artifacts: collected.records,
    findings: report.errors,
  };
  return saveRun(workspace, run);
}

async function completeReview({ workspace, review, result, findings }) {
  if (!["passed", "failed"].includes(result)) throw new Error("Review result must be passed or failed");
  if (result === "passed" && findings?.trim()) throw new Error("Resolve review findings before passing");
  const run = await readRun(workspace);
  const phase = PHASE_ORDER.find((name) => run.phases[name].status === "in_progress");
  if (!phase || run.phases[phase].check?.status !== "awaiting_validation") {
    throw new Error("No phase is awaiting validation");
  }
  // Fence late results, including a replaced review of identical bytes. No agent identity is involved.
  if (!review || review !== run.phases[phase].check.review) {
    throw new Error("Review is stale or is not the current review; use its original completion command");
  }
  await assertPrerequisitesCompleteAndFresh(run, phase);
  const current = run.phases[phase];
  const freshness = await artifactsFresh(current.check.artifacts, "Staged");
  current.check.status = freshness.passed ? result : "failed";
  current.check.findings = freshness.passed ? (findings?.trim() ? [findings.trim()] : []) : freshness.errors;
  if (current.check.status === "passed") {
    Object.assign(current.artifacts, current.check.artifacts);
    if (phase === "derived" && requiredArtifactRoles(run, phase).length) {
      current.check = null;
    } else {
      current.status = "complete";
      current.check = { status: "passed" };
    }
  }
  return saveRun(workspace, run);
}

async function staleApprovedContent(run) {
  const source = await preparedSourceFresh(run);
  if (!source.passed) return { phase: "transcript", errors: source.errors };
  for (const phase of PHASE_ORDER) {
    const current = run.phases[phase];
    const freshness = current.status === "complete"
      ? await completedPhaseFresh(run, phase)
      : await artifactsFresh(current.artifacts, "Approved");
    if (!freshness.passed) return { phase, errors: freshness.errors };
    if (current.status !== "complete") break;
  }
  return null;
}

async function assertInputFresh(run) {
  const freshness = await artifactsFresh({ original: run.input_fingerprint }, "Input");
  if (!freshness.passed) throw new Error(freshness.errors.join("; ") + "; restore the original or initialize a separate run");
}

async function preparedSourceFresh(run) {
  return artifactsFresh(run.source_provenance ? {
    source_text: run.source_provenance.source_text,
    source_units: run.source_provenance.source_units,
  } : {}, "Prepared");
}

function referencePaths(run, phase) {
  return Object.fromEntries([...previousPhases(phase), phase].flatMap((previous) =>
    Object.entries(run.phases[previous].artifacts).map(([role, record]) => [role, record.path])));
}

async function nextAction(run) {
  try {
    await assertInputFresh(run);
  } catch (error) {
    return { actor: "runner", action: "wait", phase: "transcript", reason: error.message };
  }
  const stale = await staleApprovedContent(run);
  if (stale) {
    return { actor: "runner", action: "wait", phase: stale.phase,
      reason: "Approved content is stale; resume this run: " + stale.errors.join("; ") };
  }
  const phase = PHASE_ORDER.find((name) => run.phases[name].status !== "complete");
  if (!phase) return { actor: "runner", action: "cleanup", phase: "delivery" };
  const current = run.phases[phase];
  if (current.status === "pending") return { actor: "kernel", action: "begin_phase", phase };
  if (current.status === "blocked") {
    return { actor: "runner", action: "wait", phase, reason: current.block_reason };
  }
  if (phase === "transcript" && !run.source_provenance) {
    return { actor: "kernel", action: "prepare_source", phase, artifact_paths: artifactPaths(run, phase) };
  }
  const check = current.check;
  const paths = { artifact_paths: artifactPaths(run, phase), reference_paths: referencePaths(run, phase) };
  if (check?.status === "awaiting_validation") {
    return { actor: "validator", action: "validate", phase, ...paths,
      complete_review_command: ["complete-review", "--workspace", run.workspace, "--review", check.review] };
  }
  return { actor: "runner", action: check ? "repair" : "produce", phase, ...paths,
    ...(check ? { findings: check.findings } : {}) };
}

async function currentWork(run) {
  return { workspace: run.workspace, input_path: run.input_path,
    selected_outputs: run.selected_outputs, required_internal_outputs: run.required_internal_outputs,
    next_action: await nextAction(run) };
}

async function blockRun({ workspace, reason }) {
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new Error("Block reason is required");
  }
  const run = await readRun(workspace);
  const phase = PHASE_ORDER.find((name) => run.phases[name].status === "in_progress");
  if (!phase) throw new Error("No in-progress phase can be blocked");
  const current = run.phases[phase];
  current.status = "blocked";
  current.block_reason = reason.trim();
  invalidateUnfinishedReview(current);
  return saveRun(workspace, run);
}

function invalidateUnfinishedReview(current) {
  if (current.check?.status === "awaiting_validation") {
    current.check = { status: "failed", findings: ["Interrupted review invalidated; stage and fully review the current artifacts again"] };
  }
}

async function resumeRun({ workspace, phase: requestedPhase }) {
  const run = await readRun(workspace);
  await assertInputFresh(run);
  const active = PHASE_ORDER.find((name) => run.phases[name].status !== "complete");
  if (requestedPhase) assertKnownPhase(requestedPhase);
  const stale = await staleApprovedContent(run);
  let phase = requestedPhase ?? active;
  if (stale && (!phase || PHASE_ORDER.indexOf(stale.phase) < PHASE_ORDER.indexOf(phase))) phase = stale.phase;
  if (active && PHASE_ORDER.indexOf(phase) > PHASE_ORDER.indexOf(active)) {
    throw new Error("Cannot resume beyond the first unfinished phase: " + active);
  }
  if (phase && (stale || requestedPhase)) {
    for (const name of PHASE_ORDER.slice(PHASE_ORDER.indexOf(phase))) run.phases[name] = emptyPhase();
    if (requiredArtifactRoles(run, phase).length) {
      run.phases[phase].status = "in_progress";
      run.phases[phase].check = { status: "failed", findings: stale?.errors ?? ["Review revoked before editing; fully check this phase and all dependent outputs again"] };
    }
    if (phase === "transcript" && !(await preparedSourceFresh(run)).passed) run.source_provenance = null;
    return saveRun(workspace, run);
  }
  if (!phase || run.phases[phase].status === "pending") return run;
  await assertPrerequisitesCompleteAndFresh(run, phase);
  const current = run.phases[phase];
  current.status = "in_progress";
  current.block_reason = null;
  invalidateUnfinishedReview(current);
  return saveRun(workspace, run);
}

async function removeOwnedWorkspace(workspace, { requireComplete }) {
  const absolute = path.resolve(workspace);
  const forbidden = new Set([
    path.parse(absolute).root,
    path.resolve(os.homedir()),
    path.resolve(process.cwd()),
  ]);
  if (forbidden.has(absolute)) {
    throw new Error("Refusing unsafe workspace removal: " + absolute);
  }
  await regularDirectory(absolute, "Removal target");
  if (!path.basename(absolute).startsWith("meeting-minute-")) {
    throw new Error("Refusing removal of a non-owned workspace name: " + absolute);
  }
  const run = requireComplete
    ? await readRun(absolute)
    : await readOwnedRunForAbandon(absolute);
  if (requireComplete && run.phases.delivery.status !== "complete") {
    throw new Error("Cleanup requires delivery phase complete; use abandon for an unfinished run");
  }
  if (requireComplete) {
    await assertInputFresh(run);
    const stale = await staleApprovedContent(run);
    if (stale) {
      throw new Error(
        "Refusing cleanup because completed phase "
        + stale.phase
        + " is stale: "
        + stale.errors.join("; "),
      );
    }
  }
  if (!run.workspace_owned || path.dirname(run.manifest_path) !== absolute) {
    throw new Error("Run manifest does not declare ownership of this workspace");
  }
  const outputDirectories = Object.values(run.output_directories ?? {});
  const realWorkspace = await realpath(absolute);
  for (const protectedPath of [run.input_path, ...outputDirectories, os.homedir(), process.cwd()]) {
    if (!protectedPath || isInside(absolute, protectedPath)) {
      throw new Error("Refusing removal containing input, output, or caller paths");
    }
    try {
      if (isInside(realWorkspace, await realpath(protectedPath))) {
        throw new Error("Refusing removal containing real input, output, or caller paths");
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const marker = (await readFile(path.join(absolute, MARKER_NAME), "utf8")).trim();
  if (marker !== run.run_id) {
    throw new Error("Workspace ownership marker does not match the run manifest");
  }
  if (run.schema_version === 6) {
    const ownedNames = new Set([MANIFEST_NAME, MARKER_NAME, ...Object.values(INTERNAL_ARTIFACT_FILES)]);
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      if (!ownedNames.has(entry.name) || !entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("Refusing removal of unrecognized workspace content: " + entry.name);
      }
    }
  }
  await rm(absolute, { recursive: true, force: false });
  return absolute;
}

async function cleanupRun(workspace) { return removeOwnedWorkspace(workspace, { requireComplete: true }); }

async function abandonRun(workspace) { return removeOwnedWorkspace(workspace, { requireComplete: false }); }

function parseCli(argv) {
  const [command, ...tokens] = argv;
  const values = {};
  const allowed = COMMAND_OPTIONS[command];
  for (let index = 0; index < tokens.length; index += 2) {
    const token = tokens[index];
    const value = tokens[index + 1];
    if (!token?.startsWith("--") || value == null || value.startsWith("--")) {
      throw new Error(
        "Invalid argument; expected --option value near: " + (token ?? "<missing>"),
      );
    }
    const key = token.slice(2);
    if (allowed && !allowed.has(key)) throw new Error("Unknown option for " + command + ": --" + key);
    if (Object.hasOwn(values, key)) throw new Error("Duplicate option: --" + key);
    values[key] = value;
  }
  return { command, values };
}

function parseBoolean(value, label) {
  if (value == null) return false;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(label + " must be true or false");
}

function usageText() {
  return "Usage:\n"
    + "  workflow.mjs init --input PATH [--workspace-root DIR] [--outputs MODE,...] [--detailed-output-dir DIR] [--brief-output-dir DIR] [--redacted-output-dir DIR]\n"
    + "  workflow.mjs begin --workspace RUN --phase PHASE | prepare-source --workspace RUN --text PATH [--extracted true|false]\n"
    + "  workflow.mjs stage-attempt --workspace RUN | complete-review --workspace RUN --review TOKEN --result passed|failed [--findings TEXT]\n"
    + "  Use next_action.complete_review_command unchanged, appending --result and optional --findings; never substitute a newer review command.\n"
    + "  workflow.mjs block --workspace RUN --reason TEXT | resume --workspace RUN [--phase PHASE] | status|cleanup|abandon --workspace RUN\n"
    + "PHASE: transcript|detailed|derived|delivery; MODE: detailed|brief|redacted\n";
}

async function runWithNextAction(operation) {
  const run = await operation();
  return currentWork(run);
}

export async function executeCommand(argv = []) {
  const { command, values } = parseCli(argv);
  let result;
  if (command === "--help" || command === "help") {
    return usageText();
  } else if (command === "init") {
    result = await initializeRun({
      inputPath: values.input,
      workspaceRoot: values["workspace-root"],
      requestedModes: values.outputs,
      detailedOutputDir: values["detailed-output-dir"],
      briefOutputDir: values["brief-output-dir"],
      redactedOutputDir: values["redacted-output-dir"],
    });
    result = await currentWork(result);
  } else if (command === "begin") {
    result = await runWithNextAction(() => beginPhase({
      workspace: values.workspace,
      phase: values.phase,
    }));
  } else if (command === "prepare-source") {
    const artifacts = await prepareSourceArtifacts({
      workspace: values.workspace,
      textPath: values.text,
      extracted: parseBoolean(values.extracted, "--extracted"),
    });
    result = {
      artifacts,
      ...await currentWork(await readRun(values.workspace)),
    };
  } else if (command === "stage-attempt") {
    result = await runWithNextAction(() => stageAttempt({
      workspace: values.workspace,
    }));
  } else if (command === "complete-review") {
    result = await runWithNextAction(() => completeReview({
      workspace: values.workspace, review: values.review, result: values.result, findings: values.findings,
    }));
  } else if (command === "block") {
    result = await runWithNextAction(() => blockRun({
      workspace: values.workspace,
      reason: values.reason,
    }));
  } else if (command === "resume") {
    result = await runWithNextAction(() => resumeRun({
      workspace: values.workspace, phase: values.phase,
    }));
  } else if (command === "status") {
    result = await currentWork(await readRun(values.workspace));
  } else if (command === "cleanup") {
    const workspace = await cleanupRun(values.workspace);
    result = {
      cleaned: true,
      workspace,
      next_action: { actor: "runner", action: "done", phase: "delivery" },
    };
  } else if (command === "abandon") {
    const workspace = await abandonRun(values.workspace);
    result = {
      abandoned: true,
      workspace,
      next_action: { actor: "runner", action: "done", phase: null },
    };
  } else {
    throw new Error(
      "Usage: workflow.mjs init|begin|prepare-source|stage-attempt|complete-review"
      + "|block|resume|status|cleanup|abandon [options]",
    );
  }
  return result;
}

async function main(argv = process.argv.slice(2)) {
  const result = await executeCommand(argv);
  process.stdout.write(typeof result === "string" ? result : JSON.stringify(result) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
}
