#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import ts from "../../../apps/desktop/node_modules/typescript/lib/typescript.js";
import {
  BASELINE_TRUSTED_INJECTED_RECORDER_PARAMETERS,
} from "./error-surface-baseline-compatibility.mjs";

export const ERROR_SURFACE_RULES = Object.freeze({
  localApiCodeDegradation: "CW-ERROR-001",
  emptyPromiseCatch: "CW-ERROR-002",
  emptyCatchClause: "CW-ERROR-003",
  genericFixedCatchCopy: "CW-ERROR-004",
  bestEffortWithoutRecorder: "CW-ERROR-005",
  unsafeRecorderOperation: "CW-ERROR-006",
  recorderWithoutAnnotation: "CW-ERROR-007",
  bestEffortMissingReason: "CW-ERROR-008",
  mutedCatchSideEffect: "CW-ERROR-009",
  mutedPromiseRejection: "CW-ERROR-010",
  eagerPromiseInvocation: "CW-ERROR-011",
});

const SOURCE_EXTENSIONS = new Set([".cjs", ".js", ".jsx", ".mjs", ".ts", ".tsx"]);
const EXCLUDED_DIRECTORIES = new Set([
  ".claude",
  ".git",
  ".superpowers",
  ".worktrees",
  "__tests__",
  "build",
  "coverage",
  "dist",
  "fixtures",
  "generated",
  "node_modules",
  "out",
  "target",
  "tests",
  "vendor",
]);
const TEST_FILE = /(?:^|\.)(?:test|spec)\.[^.]+$/iu;
const GENERATED_FILE = /(?:^|\.)(?:generated|gen)\.[^.]+$/iu;
const BEST_EFFORT_ANNOTATION = /^\/\/\s*error-policy:\s*best-effort(?:[ \t]+([^\r\n]+))?$/u;
const EXPECTED_FAILURE_ANNOTATION = /^\/\/\s*error-policy:\s*expected-failure[ \t]+([^\r\n]+)$/u;
const SAFE_OPERATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const GENERIC_FAILURE_COPY = /(?:失败|出错|异常)|(?:failed|unable|error)/iu;
const ALLOWED_DISPOSITIONS = new Set([
  "user-visible",
  "status-visible",
  "best-effort-diagnostic-only",
]);
const EXPECTED_AUDIT_BASELINE = "fcc2c4983d16cdd4e7cbc2674d56e8bb600adb4d";
const KNOWN_RULE_IDS = new Set(Object.values(ERROR_SURFACE_RULES));
const FAILURE_RECORDER_NAMES = new Set([
  "createNativeOperationFailure",
  "fallbackDiagnosticWriter",
  "nativeBestEffortFailure",
  "nativeFailure",
  "recordBestEffortFailure",
  "recordBestEffortFailureHandler",
  "recordBestEffortFailureOrNullHandler",
  "recordElectronBestEffortFailure",
  "recordFailure",
  "recordFailureHandler",
  "recordFailureOrNullHandler",
  "recordLocalApiFailure",
  "recordStructuredFailure",
  "recordUnexpectedFailure",
  "reportDiagnosticSinkFailure",
]);
const BEST_EFFORT_RECORDER_NAMES = new Set([
  "recordBestEffortFailure",
  "recordBestEffortFailureHandler",
  "recordBestEffortFailureOrNullHandler",
  "recordElectronBestEffortFailure",
]);
const STATUS_ASSIGNMENT_NAME = /(?:^|\.)(?:busy|error|errorCode|failed|failure|loading|message|notice|phase|state|status)$/iu;
const LOCAL_RECORDER_FILES = new Map([
  ["apps/desktop/electron/main.mjs", new Set([
    "nativeBestEffortFailure",
    "nativeFailure",
  ])],
  ["apps/desktop/electron/best-effort-diagnostics.mjs", new Set([
    "fallbackDiagnosticWriter",
    "recordElectronBestEffortFailure",
  ])],
  ["apps/desktop/electron/error-log.mjs", new Set(["reportDiagnosticSinkFailure"])],
  ["apps/desktop/electron/native-operation-failure.mjs", new Set([
    "createNativeOperationFailure",
    "fallbackDiagnosticWriter",
  ])],
  ["apps/desktop/src/platform/error-diagnostics.ts", new Set([
    "recordBestEffortFailure",
    "recordBestEffortFailureHandler",
    "recordBestEffortFailureOrNullHandler",
    "recordFailure",
    "recordFailureHandler",
    "recordFailureOrNullHandler",
    "recordLocalApiFailure",
    "recordStructuredFailure",
    "recordUnexpectedFailure",
  ])],
]);
const TRUSTED_INJECTED_RECORDER_PARAMETERS = new Map([
  ["apps/desktop/electron/desktop-operational-lifecycle.mjs", new Map([
    ["recordElectronBestEffortFailure", {
      owners: new Set(["createDesktopOperationalLifecycle"]),
      recorderName: "recordElectronBestEffortFailure",
    }],
  ])],
  ["apps/desktop/electron/cata-office/editor-initialization.mjs", new Map([
    ["recordElectronBestEffortFailure", {
      owners: new Set(["createCataOfficeEditorInitialization"]),
      recorderName: "recordElectronBestEffortFailure",
    }],
  ])],
  ["apps/desktop/electron/workbench-window-runtime.mjs", new Map([
    ["nativeFailure", {
      owners: new Set(["createWorkbenchWindowRuntime"]),
      recorderName: "nativeFailure",
    }],
    ["nativeBestEffortFailure", {
      owners: new Set(["createWorkbenchWindowRuntime"]),
      recorderName: "nativeBestEffortFailure",
    }],
  ])],
  ["apps/desktop/electron/data-recovery-ipc.mjs", new Map([
    ["nativeFailure", {
      owners: new Set(["registerDataRecoveryIpc"]),
      recorderName: "nativeFailure",
    }],
  ])],
  ["apps/desktop/electron/attachment-inspection-batch.mjs", new Map([
    ["reportFailure", {
      owners: new Set(["inspectAttachmentBatch"]),
      recorderName: "createNativeOperationFailure",
    }],
  ])],
  ["apps/desktop/electron/microphone-permission.mjs", new Map([
    ["reportFailure", {
      owners: new Set(["requestMicrophoneAccess"]),
      recorderName: "createNativeOperationFailure",
    }],
  ])],
  ["apps/desktop/electron/migration-ipc.mjs", new Map([
    ["reportFailure", {
      owners: new Set(["registerMigrationIpc"]),
      recorderName: "createNativeOperationFailure",
    }],
  ])],
  ["apps/desktop/electron/project-directory.mjs", new Map([
    ["reportFailure", {
      owners: new Set(["createProjectDirectory"]),
      recorderName: "createNativeOperationFailure",
    }],
  ])],
  ["apps/desktop/src/features/conversation/conversation-image-loader.ts", new Map([
    ["recordFailure", {
      owners: new Set(["createConversationImageLoader"]),
      recorderName: "recordFailure",
    }],
  ])],
  ["apps/desktop/src/platform/NativeWebviewSurface.tsx", new Map([
    ["onFailure", {
      owners: new Set(["createSerializedBoundsSynchronizer"]),
      recorderName: "recordFailure",
    }],
  ])],
  ["apps/desktop/src/ui/hooks/useLoadMoreSentinel.ts", new Map([
    ["onFailure", {
      owners: new Set(["useLoadMoreSentinel"]),
      recorderName: "recordFailure",
    }],
  ])],
  ["apps/desktop/src/ui/patterns/error-notice/ErrorNotice.tsx", new Map([
    ["onCopyFailure", {
      owners: new Set(["ErrorNoticeView"]),
      recorderName: "recordFailure",
    }],
  ])],
]);
const TRUSTED_TERMINAL_CATCH_IMPLEMENTATIONS = new Map([
  ["apps/desktop/src/local-backend/client/local-api-transport.ts", new Map([
    ["reportLocalApiDiagnosticSinkFailure", new Set(["console.error"])],
  ])],
  ["apps/desktop/electron/best-effort-diagnostics.mjs", new Map([
    ["fallbackDiagnosticWriter", new Set(["process.stderr.write"])],
  ])],
  ["apps/desktop/electron/error-log.mjs", new Map([
    ["reportDiagnosticSinkFailure", new Set(["console.error"])],
  ])],
  ["apps/desktop/electron/native-operation-failure.mjs", new Map([
    ["fallbackDiagnosticWriter", new Set(["process.stderr.write"])],
  ])],
  ["apps/desktop/src/platform/error-diagnostics.ts", new Map([
    ["reportRendererDiagnosticSinkFailure", new Set(["console.error"])],
  ])],
]);
const TRUSTED_TERMINAL_PROMISE_IMPLEMENTATIONS = new Map([
  ["apps/desktop/electron/best-effort-diagnostics.mjs", new Map([
    ["writeConfiguredRecord", new Set(["fallbackDiagnosticWriter"])],
  ])],
  ["apps/desktop/electron/native-operation-failure.mjs", new Map([
    ["createNativeOperationFailure", new Set(["fallbackDiagnosticWriter"])],
  ])],
  ["apps/desktop/src/platform/error-diagnostics.ts", new Map([
    ["recordNormalizedFailure", new Set(["reportRendererDiagnosticSinkFailure"])],
  ])],
]);

export const ERROR_SURFACE_BASELINE_PATH_RENAMES = Object.freeze({
  "apps/desktop/electron/core-process.mjs": "apps/desktop/electron/local-backend-process.mjs",
  "apps/desktop/src/app/runtime/use-runtime-session.ts": "apps/desktop/src/app/session/use-workbench-session.ts",
  "apps/desktop/src/core/client/local-api-transport.ts": "apps/desktop/src/local-backend/client/local-api-transport.ts",
  "apps/desktop/src/core/local-api-client.ts": "apps/desktop/src/local-backend/local-api-client.ts",
  "scripts/verify-error-log.mjs": "scripts/diagnostics/verification/verify-error-log.mjs",
  "scripts/electron-vendor-cache.mjs": "scripts/packaging/electron/electron-vendor-cache.mjs",
  "scripts/macos-code-signing.mjs": "scripts/packaging/platform/macos/macos-code-signing.mjs",
  "scripts/release/windows-install-verifier-worker.mjs": "scripts/release/operator/windows-install-verifier/windows-install-verifier-worker.mjs",
});

export function scanErrorSurfaces(root) {
  const rootPath = path.resolve(root);
  const violations = [];
  for (const absolutePath of productionSourceFiles(rootPath)) {
    const relativePath = path.relative(rootPath, absolutePath).split(path.sep).join("/");
    const text = fs.readFileSync(absolutePath, "utf8");
    const sourceFile = ts.createSourceFile(
      absolutePath,
      text,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(absolutePath),
    );
    violations.push(...scanSourceFile(sourceFile, relativePath, text));
  }
  return violations.sort(compareViolation);
}

export function replayBaselineCandidates(root, revision = EXPECTED_AUDIT_BASELINE) {
  if (!/^[0-9a-f]{40}$/u.test(revision)) throw new TypeError("Baseline revision must be a full Git SHA.");
  const rootPath = path.resolve(root);
  const listing = runGit(rootPath, [
    "ls-tree",
    "-r",
    "-z",
    "--format=%(objectname)%x09%(path)",
    revision,
  ]).toString("utf8");
  const entries = listing.split("\0").filter(Boolean).map((line) => {
    const separator = line.indexOf("\t");
    if (separator < 1) throw new Error("Git baseline tree returned an invalid entry.");
    return { objectId: line.slice(0, separator), relativePath: line.slice(separator + 1) };
  }).filter(({ relativePath }) => isProductionSourcePath(relativePath));
  const blobs = readGitBlobs(rootPath, entries.map(({ objectId }) => objectId));
  const baselineTrustedInjectedRecorders = new Map([
    ...TRUSTED_INJECTED_RECORDER_PARAMETERS,
    ...BASELINE_TRUSTED_INJECTED_RECORDER_PARAMETERS,
  ]);
  const candidates = [];
  for (const [index, entry] of entries.entries()) {
    const content = blobs[index].toString("utf8");
    const sourceFile = ts.createSourceFile(
      entry.relativePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(entry.relativePath),
    );
    const sourceSha256 = crypto.createHash("sha256").update(content).digest("hex");
    candidates.push(...scanSourceFile(
      sourceFile,
      entry.relativePath,
      content,
      baselineTrustedInjectedRecorders,
    ).map((candidate) => ({
      ...candidate,
      sourceSha256,
    })));
  }
  return candidates.sort(compareViolation).map(({
    path: candidatePath,
    line,
    construct,
    operation,
    ruleId,
    sourceSha256,
  }) => ({
    path: ERROR_SURFACE_BASELINE_PATH_RENAMES[candidatePath] ?? candidatePath,
    line,
    construct,
    operation,
    ruleId,
    sourceSha256,
  }));
}

function runGit(root, args, options = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: null,
    maxBuffer: 128 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = result.stderr?.toString("utf8").trim() || "Git baseline replay failed.";
    throw new Error(detail);
  }
  return result.stdout;
}

function readGitBlobs(root, objectIds) {
  if (objectIds.length === 0) return [];
  const output = runGit(root, ["cat-file", "--batch"], {
    input: Buffer.from(`${objectIds.join("\n")}\n`, "utf8"),
  });
  const blobs = [];
  let offset = 0;
  for (const objectId of objectIds) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) throw new Error("Git baseline blob header was truncated.");
    const header = output.subarray(offset, headerEnd).toString("utf8");
    const match = header.match(/^([0-9a-f]{40}) blob ([0-9]+)$/u);
    if (!match || match[1] !== objectId) throw new Error(`Git baseline blob mismatch: ${header}`);
    const size = Number.parseInt(match[2], 10);
    const start = headerEnd + 1;
    const end = start + size;
    if (!Number.isSafeInteger(size) || size < 0 || end >= output.length || output[end] !== 0x0a) {
      throw new Error(`Git baseline blob was truncated: ${objectId}`);
    }
    blobs.push(output.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

export function validateErrorSurfaceAudit(root, audit) {
  const rootPath = path.resolve(root);
  const problems = [];
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) {
    return ["audit must be an object"];
  }
  if (audit.version !== 2) problems.push("audit.version must be 2");
  if (!Array.isArray(audit.entries)) return [...problems, "audit.entries must be an array"];
  if (audit.baselineRevision !== EXPECTED_AUDIT_BASELINE) {
    problems.push(`audit.baselineRevision must be ${EXPECTED_AUDIT_BASELINE}`);
  }
  let baselineCandidates = [];
  if (audit.baselineRevision === EXPECTED_AUDIT_BASELINE) {
    try {
      baselineCandidates = replayBaselineCandidates(rootPath, audit.baselineRevision);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problems.push(`audit baseline replay failed: ${detail}`);
    }
  }
  const candidateDigest = baselineCandidateDigest(baselineCandidates);
  if (audit.candidateCount !== baselineCandidates.length) {
    problems.push(`audit.candidateCount must equal replayed baseline count ${baselineCandidates.length}`);
  }
  if (audit.candidateSha256 !== candidateDigest) {
    problems.push(`audit.candidateSha256 must equal replayed baseline digest ${candidateDigest}`);
  }
  if (audit.entries.length !== baselineCandidates.length) {
    problems.push(`audit.entries must contain exactly ${baselineCandidates.length} replayed candidates`);
  }

  const seen = new Set();
  for (const [index, entry] of audit.entries.entries()) {
    const prefix = `audit.entries[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${prefix} must be an object`);
      continue;
    }
    for (const field of [
      "path",
      "construct",
      "operation",
      "disposition",
      "ruleId",
      "sourceSha256",
    ]) {
      if (typeof entry[field] !== "string" || entry[field].trim().length === 0) {
        problems.push(`${prefix}.${field} must be a non-empty string`);
      }
    }
    if (!Number.isSafeInteger(entry.line) || entry.line < 1) {
      problems.push(`${prefix}.line must be a positive integer`);
    }
    if (typeof entry.path === "string") {
      const normalized = entry.path.replaceAll("\\", "/");
      if (normalized !== entry.path || path.isAbsolute(entry.path) || normalized.split("/").includes("..")) {
        problems.push(`${prefix}.path must be a normalized repository-relative path`);
      }
    }
    if (typeof entry.operation === "string" && !SAFE_OPERATION.test(entry.operation)) {
      problems.push(`${prefix}.operation must be a static safe label`);
    }
    if (!ALLOWED_DISPOSITIONS.has(entry.disposition)) {
      problems.push(`${prefix}.disposition is invalid`);
    }
    if (!KNOWN_RULE_IDS.has(entry.ruleId)) {
      problems.push(`${prefix}.ruleId is invalid`);
    }
    if (typeof entry.sourceSha256 === "string" && !/^[0-9a-f]{64}$/u.test(entry.sourceSha256)) {
      problems.push(`${prefix}.sourceSha256 is invalid`);
    }
    if (entry.disposition === "best-effort-diagnostic-only"
      && (typeof entry.reason !== "string" || entry.reason.trim().length === 0)) {
      problems.push(`${prefix}.reason is required for best-effort diagnostics`);
    }
    const key = `${entry.path}:${entry.line}:${entry.construct}`;
    if (seen.has(key)) problems.push(`${prefix} duplicates ${key}`);
    seen.add(key);
    const baseline = baselineCandidates[index];
    if (baseline && !sameCandidate(entry, baseline)) {
      problems.push(`${prefix} does not match replayed baseline candidate ${candidateKey(baseline)}`);
    }
  }
  const classificationDigest = auditClassificationDigest(audit.entries);
  if (audit.classificationSha256 !== classificationDigest) {
    problems.push(`audit classification digest mismatch: ${classificationDigest}`);
  }
  return problems;
}

function baselineCandidateDigest(entries) {
  return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function auditClassificationDigest(entries) {
  const candidates = entries.map(({
    path: candidatePath,
    line,
    construct,
    operation,
    ruleId,
    disposition,
    reason,
    sourceSha256,
  }) => ({
    path: candidatePath,
    line,
    construct,
    operation,
    ruleId,
    disposition,
    reason: reason ?? null,
    sourceSha256,
  }));
  return crypto.createHash("sha256").update(JSON.stringify(candidates)).digest("hex");
}

function sameCandidate(entry, candidate) {
  return entry.path === candidate.path
    && entry.line === candidate.line
    && entry.construct === candidate.construct
    && entry.operation === candidate.operation
    && entry.ruleId === candidate.ruleId
    && entry.sourceSha256 === candidate.sourceSha256;
}

function candidateKey(candidate) {
  return `${candidate.ruleId}:${candidate.path}:${candidate.line}:${candidate.construct}`;
}

function scanSourceFile(
  sourceFile,
  relativePath,
  text,
  trustedInjectedRecorderParameters = TRUSTED_INJECTED_RECORDER_PARAMETERS,
) {
  const violations = [];
  const statements = collectNodes(sourceFile, ts.isStatement).sort(
    (left, right) => left.getStart(sourceFile) - right.getStart(sourceFile)
      || left.getEnd() - right.getEnd(),
  );
  const annotations = collectAnnotations(sourceFile, text, statements);
  const annotationByStatement = new Map(annotations.map((entry) => [entry.statement, entry]));
  const trustedRecorders = collectTrustedRecorderBindings(
    sourceFile,
    relativePath,
    trustedInjectedRecorderParameters,
  );
  const recorderCalls = collectNodes(
    sourceFile,
    (node) => isBestEffortRecorderCall(node, trustedRecorders),
  );
  const eagerPromiseWrappers = collectEagerPromiseWrappers(sourceFile);
  const officeFailureFactories = collectOfficeFailureFactories(sourceFile, relativePath);

  for (const annotation of annotations) {
    if (annotation.reason.length === 0) {
      violations.push(makeViolation(
        sourceFile,
        relativePath,
        annotation.offset,
        ERROR_SURFACE_RULES.bestEffortMissingReason,
        "best-effort-annotation",
        inferOperation(annotation.statement, sourceFile),
      ));
    }
    const calls = recorderCalls.filter((call) => containsNode(annotation.statement, call));
    if (calls.length === 0) {
      violations.push(makeViolation(
        sourceFile,
        relativePath,
        annotation.offset,
        ERROR_SURFACE_RULES.bestEffortWithoutRecorder,
        "best-effort-annotation",
        inferOperation(annotation.statement, sourceFile),
      ));
      continue;
    }
    for (const call of calls) {
      const operation = recorderOperation(call);
      if (!isSafeOperationLiteral(call.arguments[0])) {
        violations.push(makeViolation(
          sourceFile,
          relativePath,
          call.getStart(sourceFile),
          ERROR_SURFACE_RULES.unsafeRecorderOperation,
          "best-effort-recorder",
          operation,
        ));
      }
    }
  }

  for (const call of recorderCalls) {
    const annotation = nearestContainingAnnotation(call, annotations);
    if (!annotation) {
      violations.push(makeViolation(
        sourceFile,
        relativePath,
        call.getStart(sourceFile),
        ERROR_SURFACE_RULES.recorderWithoutAnnotation,
        "best-effort-recorder",
        recorderOperation(call),
      ));
    }
  }

  visit(sourceFile, (node) => {
    if (ts.isCatchClause(node)) {
      if (isInsideTrustedRecorderImplementation(node, sourceFile, relativePath, "catch")) return;
      const annotation = nearestContainingAnnotation(node, annotations);
      if (annotation && !annotationHasRecorder(annotation, recorderCalls)) return;
      if (node.block.statements.length === 0) {
        violations.push(makeViolation(
          sourceFile,
          relativePath,
          node.getStart(sourceFile),
          ERROR_SURFACE_RULES.emptyCatchClause,
          "empty-catch-clause",
          inferCatchOperation(node, sourceFile),
        ));
        return;
      }
      const expectedFailureAnnotation = hasExpectedFailureAnnotation(node, sourceFile, text);
      const expectedProbeFallback = expectedFailureAnnotation
        && isExpectedFailureProbeFallback(node);
      const codeDegradation = degradesCaughtLocalApiCode(node);
      if (codeDegradation) {
        violations.push(makeViolation(
          sourceFile,
          relativePath,
          node.getStart(sourceFile),
          ERROR_SURFACE_RULES.localApiCodeDegradation,
          "local-api-code-degradation",
          inferCatchOperation(node, sourceFile),
        ));
      }
      const genericCopy = findGenericFixedCopy(node.block);
      if ((isMutedCatchSideEffect(node, trustedRecorders)
          || expectedFailureAnnotation && !expectedProbeFallback)
        && !expectedProbeFallback
        && !catchReturnsOfficeFailure(node, officeFailureFactories)
        && !genericCopy
        && !codeDegradation) {
        violations.push(makeViolation(
          sourceFile,
          relativePath,
          node.getStart(sourceFile),
          ERROR_SURFACE_RULES.mutedCatchSideEffect,
          "muted-catch-side-effect",
          inferCatchOperation(node, sourceFile),
        ));
      }
      if (genericCopy) {
        violations.push(makeViolation(
          sourceFile,
          relativePath,
          genericCopy.getStart(sourceFile),
          ERROR_SURFACE_RULES.genericFixedCatchCopy,
          "generic-fixed-catch-copy",
          inferCatchOperation(node, sourceFile),
        ));
      }
    }
    if (isPromiseCatchCall(node) && isEmptyPromiseCatch(node)) {
      if (isEarlyRejectionObserver(node)) return;
      const statement = nearestStatement(node);
      const annotation = statement ? annotationByStatement.get(statement) : null;
      if (annotation) return;
      violations.push(makeViolation(
        sourceFile,
        relativePath,
        node.getStart(sourceFile),
        ERROR_SURFACE_RULES.emptyPromiseCatch,
        "empty-promise-catch",
        promiseCatchOperation(node),
      ));
    }
    if (isDiscardingPromiseRejection(node, trustedRecorders)) {
      if (isInsideTrustedRecorderImplementation(node, sourceFile, relativePath, "promise")) return;
      const statement = nearestStatement(node);
      const annotation = statement ? annotationByStatement.get(statement) : null;
      if (annotation) return;
      violations.push(makeViolation(
        sourceFile,
        relativePath,
        node.getStart(sourceFile),
        ERROR_SURFACE_RULES.mutedPromiseRejection,
        "muted-promise-rejection",
        promiseRejectionOperation(node),
      ));
    }
    if (isEagerPromiseInvocation(node, eagerPromiseWrappers)) {
      violations.push(makeViolation(
        sourceFile,
        relativePath,
        node.getStart(sourceFile),
        ERROR_SURFACE_RULES.eagerPromiseInvocation,
        "eager-promise-invocation",
        eagerPromiseOperation(node, eagerPromiseWrappers),
      ));
    }
  });

  return deduplicateViolations(violations);
}

const OFFICE_FAILURE_HELPERS = new Map([
  ["office/engine/apps/docs/src/main/docs-main.ts", new Set(["docsFailure", "saveFailure"])],
  ["office/engine/apps/docs/src/main/docx-package-validation.ts", new Set(["packageFailure"])],
  ["office/engine/apps/sheets/src/main/xlsx-package-validation.ts", new Set(["packageFailure"])],
]);

function collectOfficeFailureFactories(sourceFile, relativePath) {
  const bindings = new Set();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)
      || !ts.isStringLiteral(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== "@genoffice/office-runtime"
      || statement.importClause?.isTypeOnly
      || !statement.importClause?.namedBindings
      || !ts.isNamedImports(statement.importClause.namedBindings)) continue;
    for (const element of statement.importClause.namedBindings.elements) {
      if (!element.isTypeOnly && (element.propertyName?.text ?? element.name.text) === "failed"
        && isUnambiguousImmutableBinding(sourceFile, element.name)) bindings.add(element.name);
    }
  }
  for (const statement of sourceFile.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body
      || statement.asteriskToken
      || statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
      || !OFFICE_FAILURE_HELPERS.get(relativePath)?.has(statement.name.text)
      || !isUnambiguousImmutableBinding(sourceFile, statement.name)) continue;
    if (onlyOfficeFailureExits(statement.body, bindings)) bindings.add(statement.name);
  }
  return bindings;
}

function isUnambiguousImmutableBinding(sourceFile, declaration) {
  // Fail closed on same-name declarations anywhere in the file, including var,
  // loop and destructuring scopes that the recorder's lexical resolver omits.
  return !collectNodes(sourceFile, (node) => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node))
      && bindingNameContains(node.name, declaration.text)) return true;
    if ((ts.isFunctionLike(node) || ts.isClassDeclaration(node))
      && node.name && ts.isIdentifier(node.name) && node.name.text === declaration.text
      && node.name !== declaration) return true;
    if (ts.isImportSpecifier(node) && node.name.text === declaration.text
      && node.name !== declaration) return true;
    if (ts.isImportClause(node) && node.name?.text === declaration.text) return true;
    if (ts.isNamespaceImport(node) && node.name.text === declaration.text) return true;
    if (ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      return collectNodes(node.left, (child) => ts.isIdentifier(child)
        && child.text === declaration.text).length > 0;
    }
    return (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
      && ts.isIdentifier(node.operand) && node.operand.text === declaration.text;
  }).length;
}

function catchReturnsOfficeFailure(catchClause, bindings) {
  for (let parent = catchClause.parent; parent && !ts.isFunctionLike(parent); parent = parent.parent) {
    if (ts.isTryStatement(parent) && parent.finallyBlock) return false;
  }
  return onlyOfficeFailureExits(catchClause.block, bindings);
}

function onlyOfficeFailureExits(block, bindings) {
  const exits = officeFailureExits(block, bindings);
  return exits.has("failed") && [...exits].every((exit) => exit === "failed" || exit === "throw");
}

function officeFailureExits(statement, bindings) {
  if (ts.isBlock(statement)) {
    let exits = new Set(["continue"]);
    for (const child of statement.statements) {
      if (!exits.delete("continue")) break;
      exits = new Set([...exits, ...officeFailureExits(child, bindings)]);
    }
    return exits;
  }
  if (ts.isThrowStatement(statement)) return new Set(["throw"]);
  if (ts.isReturnStatement(statement)) {
    let expression = statement.expression;
    while (expression && (ts.isParenthesizedExpression(expression)
      || ts.isAsExpression(expression) || ts.isNonNullExpression(expression))) {
      expression = expression.expression;
    }
    const failed = expression && ts.isCallExpression(expression)
      && ts.isIdentifier(expression.expression)
      && [...bindings].some((binding) => binding.text === expression.expression.text
        && resolvesToTrustedBinding(expression.expression, new Set([binding])));
    return new Set([failed ? "failed" : "unsafe"]);
  }
  if (ts.isIfStatement(statement)) {
    return new Set([
      ...officeFailureExits(statement.thenStatement, bindings),
      ...(statement.elseStatement
        ? officeFailureExits(statement.elseStatement, bindings) : ["continue"]),
    ]);
  }
  if (ts.isTryStatement(statement)) {
    if (statement.finallyBlock) return new Set(["unsafe"]);
    return new Set([
      ...officeFailureExits(statement.tryBlock, bindings),
      ...(statement.catchClause ? officeFailureExits(statement.catchClause.block, bindings) : ["throw"]),
    ]);
  }
  if (ts.isExpressionStatement(statement) || ts.isVariableStatement(statement)
    || ts.isFunctionDeclaration(statement) || ts.isEmptyStatement(statement)) {
    return new Set(["continue"]);
  }
  return new Set(["unsafe"]);
}

function hasExpectedFailureAnnotation(catchClause, sourceFile, text) {
  const first = catchClause.block.statements[0];
  if (!first) return false;
  const ranges = ts.getLeadingCommentRanges(text, first.getFullStart()) ?? [];
  return ranges.some((range) => {
    if (range.kind !== ts.SyntaxKind.SingleLineCommentTrivia) return false;
    const match = text.slice(range.pos, range.end).match(EXPECTED_FAILURE_ANNOTATION);
    return Boolean(match?.[1]?.trim().length >= 12
      && text.slice(range.end, first.getStart(sourceFile)).trim().length === 0);
  });
}

function isExpectedFailureProbeFallback(catchClause) {
  if (catchClause.variableDeclaration) return false;
  if (!containsExecutedAwait(catchClause.parent.tryBlock)) return false;
  if (catchClause.block.statements.length !== 1) return false;
  const first = catchClause.block.statements[0];
  return ts.isReturnStatement(first) && isExpectedProbeSentinel(first.expression);
}

function containsExecutedAwait(root) {
  let found = false;
  const walk = (node) => {
    if (found) return;
    if (node !== root && ts.isFunctionLike(node)) return;
    if (ts.isAwaitExpression(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return found;
}

function isExpectedProbeSentinel(expression) {
  return Boolean(expression && (
    expression.kind === ts.SyntaxKind.NullKeyword
    || expression.kind === ts.SyntaxKind.FalseKeyword
  ));
}

function isMutedCatchSideEffect(catchClause, trustedRecorders) {
  if (catchClause.block.statements.length === 0) return false;
  if (blockAlwaysCompletesAbruptly(catchClause.block)) return false;
  const caughtName = catchClause.variableDeclaration?.name;
  const hasCaughtIdentifier = Boolean(caughtName && ts.isIdentifier(caughtName));
  if (hasCaughtIdentifier && containsCliFailureReport(catchClause.block, caughtName.text)) {
    return false;
  }
  if (failureRecorderOwnsAllContinuingPaths(
    catchClause.block,
    hasCaughtIdentifier ? caughtName.text : null,
    trustedRecorders,
  )) return false;
  const returnsBindinglessFallback = !hasCaughtIdentifier
    && containsExecutedAwait(catchClause.parent.tryBlock)
    && collectNodes(catchClause.block, ts.isReturnStatement).length > 0;
  const discardsCaughtError = Boolean(
    hasCaughtIdentifier
    && !identifierIsMeaningfullyUsed(catchClause.block, caughtName.text),
  );
  const callsRecorderImpostor = Boolean(
    hasCaughtIdentifier
    && containsUntrustedRecorderLikeCall(catchClause.block, caughtName.text),
  );
  return hasStatusMutation(catchClause.block)
    || discardsCaughtError
    || callsRecorderImpostor
    || returnsBindinglessFallback;
}

function containsUntrustedRecorderLikeCall(root, caughtName) {
  return collectNodes(root, (candidate) => {
    if (!ts.isCallExpression(candidate)) return false;
    if (staticExpressionName(candidate.expression) === "Promise.reject") return false;
    const callee = staticExpressionName(candidate.expression).split(".").at(-1) ?? "";
    if (!/(?:diagnostic|error|fail|problem|reject|report|record|throw)/iu.test(callee)
      || !callResultIsDiscarded(candidate, root)) {
      return false;
    }
    return candidate.arguments.some((argument) => directlyReferencesIdentifier(
      argument,
      caughtName,
    ));
  }).length > 0;
}

function directlyReferencesIdentifier(expression, name) {
  let current = expression;
  while (ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)) current = current.expression;
  if (ts.isIdentifier(current)) return current.text === name;
  if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    return directlyReferencesIdentifier(current.expression, name);
  }
  return false;
}

function callResultIsDiscarded(call, root) {
  if (call === root) return true;
  for (let current = call.parent; current && current !== root; current = current.parent) {
    if (ts.isExpressionStatement(current)) return true;
    if (ts.isCallExpression(current) || ts.isNewExpression(current)) return false;
  }
  return ts.isExpressionStatement(root);
}

function hasStatusMutation(root) {
  return collectNodes(root, (node) => (
    ts.isPrefixUnaryExpression(node)
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) || (
    ts.isPostfixUnaryExpression(node)
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) || (
    ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      && (
        ts.isNumericLiteral(node.right)
        || STATUS_ASSIGNMENT_NAME.test(staticExpressionName(node.left))
      )
  ) || (
    ts.isCallExpression(node)
      && /^set[A-Z_]/u.test(staticExpressionName(node.expression).split(".").at(-1) ?? "")
  )).length > 0;
}

function containsCliFailureReport(node, caughtName) {
  if (!caughtName || !ts.isBlock(node)) return false;
  const states = cliFailureStatesAfterStatements(node.statements, [0], caughtName);
  return states.length > 0 && states.every((state) => (state & 3) === 3);
}

function cliFailureStatesAfterStatements(statements, incoming, caughtName) {
  let states = incoming;
  for (const statement of statements) {
    if (states.length === 0) break;
    states = cliFailureStatesAfterStatement(statement, states, caughtName);
  }
  return [...new Set(states)];
}

function cliFailureStatesAfterStatement(statement, incoming, caughtName) {
  if (ts.isBlock(statement)) {
    return cliFailureStatesAfterStatements(statement.statements, incoming, caughtName);
  }
  if (ts.isIfStatement(statement)) {
    const active = incoming.filter((state) => (state & 4) === 0);
    const terminal = incoming.filter((state) => (state & 4) !== 0);
    const thenStates = cliFailureStatesAfterStatement(
      statement.thenStatement,
      active,
      caughtName,
    );
    const elseStates = statement.elseStatement
      ? cliFailureStatesAfterStatement(statement.elseStatement, active, caughtName)
      : active;
    return [...new Set([...terminal, ...thenStates, ...elseStates])];
  }
  if (ts.isThrowStatement(statement)) return incoming.filter((state) => (state & 4) !== 0);
  if (ts.isReturnStatement(statement)) {
    return applyCliFailureEffect(statement.expression, incoming, caughtName, "return")
      .map((state) => state | 4);
  }
  if (!ts.isExpressionStatement(statement)) return incoming;
  return applyCliFailureEffect(
    statement.expression,
    incoming,
    caughtName,
    "expression-statement",
  );
}

function applyCliFailureEffect(expression, incoming, caughtName, context) {
  if (!expression) return incoming;
  let effect = 0;
  if (ts.isCallExpression(expression)
    && ["console.error", "process.stderr.write", "errorOutput.write"].includes(
      staticExpressionName(expression.expression),
    )
    && expressionReferencesIdentifier(expression, caughtName)) effect |= 1;
  if (ts.isBinaryExpression(expression)
    && staticExpressionName(expression.left) === "process.exitCode"
    && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isNumericLiteral(expression.right)
    && Number(expression.right.text) !== 0) effect |= 2;
  if (context === "return"
    && ts.isNumericLiteral(expression)
    && Number(expression.text) !== 0) effect |= 2;
  return incoming.map((state) => (state & 4) !== 0 ? state : state | effect);
}

function identifierIsMeaningfullyUsed(node, name) {
  return collectNodes(node, (candidate) => {
    if (!ts.isIdentifier(candidate) || candidate.text !== name) return false;
    for (let current = candidate.parent; current && current !== node; current = current.parent) {
      if (ts.isFunctionLike(current)) return false;
      if (ts.isThrowStatement(current) || ts.isReturnStatement(current)) return true;
      if (ts.isExpressionStatement(current)) return false;
    }
    if (ts.isVoidExpression(node)) return false;
    if (ts.isCallExpression(node)
      && node.arguments.some((argument) => containsNode(argument, candidate))) {
      return false;
    }
    if (ts.isIdentifier(node)
      || ts.isPropertyAccessExpression(node)
      || ts.isElementAccessExpression(node)) return false;
    return true;
  }).length > 0;
}

function blockAlwaysCompletesAbruptly(block) {
  return block.statements.some(statementAlwaysCompletesAbruptly);
}

function statementAlwaysCompletesAbruptly(statement) {
  if (ts.isThrowStatement(statement)) return true;
  if (ts.isBlock(statement)) return blockAlwaysCompletesAbruptly(statement);
  if (ts.isIfStatement(statement)) {
    return Boolean(
      statement.elseStatement
      && statementAlwaysCompletesAbruptly(statement.thenStatement)
      && statementAlwaysCompletesAbruptly(statement.elseStatement)
    );
  }
  return false;
}

function isDiscardingPromiseRejection(node, trustedRecorders) {
  const handler = promiseRejectionHandler(node);
  if (!handler || isPromiseCatchCall(node) && isEmptyPromiseCatch(node)) return false;
  if (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler)) return false;
  const parameter = handler.parameters[0]?.name;
  const parameterName = parameter && ts.isIdentifier(parameter) ? parameter.text : null;
  if (parameterName && containsCliFailureReport(handler.body, parameterName)) return false;
  if (ts.isBlock(handler.body) && blockAlwaysCompletesAbruptly(handler.body)) return false;
  if (failureRecorderOwnsAllContinuingPaths(
    handler.body,
    parameterName,
    trustedRecorders,
  )) return false;
  if (handler.parameters.length === 0) return true;
  if (!parameter || !ts.isIdentifier(parameter)) return false;
  if (hasStatusMutation(handler.body)) return true;
  return containsUntrustedRecorderLikeCall(handler.body, parameter.text)
    || !identifierIsMeaningfullyUsed(handler.body, parameter.text);
}

function failureRecorderOwnsAllContinuingPaths(node, caughtName, trustedRecorders) {
  if (!ts.isBlock(node)) {
    return expressionIsCurrentFailureRecorder(node, caughtName, trustedRecorders);
  }
  const continuing = recorderOwnershipAfterStatements(
    node.statements,
    [0],
    caughtName,
    trustedRecorders,
  );
  return continuing.length > 0 && continuing.every((state) => state === 1 || state === 3);
}

function recorderOwnershipAfterStatements(
  statements,
  incoming,
  caughtName,
  trustedRecorders,
) {
  let states = incoming;
  for (const statement of statements) {
    if (states.length === 0) break;
    states = recorderOwnershipAfterStatement(
      statement,
      states,
      caughtName,
      trustedRecorders,
    );
  }
  return [...new Set(states)];
}

function recorderOwnershipAfterStatement(
  statement,
  incoming,
  caughtName,
  trustedRecorders,
) {
  if (ts.isThrowStatement(statement)) return [];
  if (ts.isReturnStatement(statement)) {
    const owned = statement.expression && expressionIsCurrentFailureRecorder(
      statement.expression,
      caughtName,
      trustedRecorders,
    )
      ? incoming.map(markOwnershipState)
      : incoming;
    return owned.map((state) => state === 0 ? 2 : state === 1 ? 3 : state);
  }
  if (ts.isBlock(statement)) {
    return recorderOwnershipAfterStatements(
      statement.statements,
      incoming,
      caughtName,
      trustedRecorders,
    );
  }
  if (ts.isIfStatement(statement)) {
    const expectedBranch = expectedFailureBranch(statement.expression, caughtName);
    const thenIncoming = expectedBranch === "then" ? incoming.map(markOwnershipState) : incoming;
    const elseIncoming = expectedBranch === "else" ? incoming.map(markOwnershipState) : incoming;
    const thenStates = recorderOwnershipAfterStatement(
      statement.thenStatement,
      thenIncoming,
      caughtName,
      trustedRecorders,
    );
    const elseStates = statement.elseStatement
      ? recorderOwnershipAfterStatement(
        statement.elseStatement,
        elseIncoming,
        caughtName,
        trustedRecorders,
      )
      : elseIncoming;
    return [...new Set([...thenStates, ...elseStates])];
  }
  if (ts.isTryStatement(statement)) {
    const tryStates = recorderOwnershipAfterStatements(
      statement.tryBlock.statements,
      incoming,
      caughtName,
      trustedRecorders,
    );
    const catchStates = statement.catchClause
      ? recorderOwnershipAfterStatements(
        statement.catchClause.block.statements,
        incoming,
        caughtName,
        trustedRecorders,
      )
      : [];
    const combined = [...new Set([...tryStates, ...catchStates])];
    return statement.finallyBlock
      ? recorderOwnershipAfterStatements(
        statement.finallyBlock.statements,
        combined,
        caughtName,
        trustedRecorders,
      )
      : combined;
  }
  if (ts.isExpressionStatement(statement)
    && expressionIsCurrentFailureRecorder(statement.expression, caughtName, trustedRecorders)) {
    return incoming.map(markOwnershipState);
  }
  return incoming;
}

function markOwnershipState(state) {
  if (state === 0) return 1;
  if (state === 2) return 3;
  return state;
}

function expectedFailureBranch(expression, caughtName) {
  if (ts.isPropertyAccessExpression(expression)
    && expression.name.text === "aborted") return "then";
  if (ts.isPrefixUnaryExpression(expression)
    && expression.operator === ts.SyntaxKind.ExclamationToken
    && ts.isPropertyAccessExpression(expression.operand)
    && expression.operand.name.text === "aborted") return "else";
  if (!ts.isBinaryExpression(expression)) return null;
  const operator = expression.operatorToken.kind;
  const equality = operator === ts.SyntaxKind.EqualsEqualsToken
    || operator === ts.SyntaxKind.EqualsEqualsEqualsToken;
  const inequality = operator === ts.SyntaxKind.ExclamationEqualsToken
    || operator === ts.SyntaxKind.ExclamationEqualsEqualsToken;
  if (!equality && !inequality) return null;
  const leftIsCode = staticExpressionName(expression.left) === `${caughtName}.code`;
  const rightIsCode = staticExpressionName(expression.right) === `${caughtName}.code`;
  const leftIsLiteral = ts.isStringLiteral(expression.left);
  const rightIsLiteral = ts.isStringLiteral(expression.right);
  if (!(leftIsCode && rightIsLiteral) && !(rightIsCode && leftIsLiteral)) return null;
  return equality ? "then" : "else";
}

function expressionIsCurrentFailureRecorder(expression, caughtName, trustedRecorders) {
  let current = expression;
  while (ts.isParenthesizedExpression(current)
    || ts.isAwaitExpression(current)
    || ts.isVoidExpression(current)
    || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  if (ts.isCallExpression(current)) {
    const recorderName = trustedRecorderName(current.expression, trustedRecorders);
    if (recorderName && FAILURE_RECORDER_NAMES.has(recorderName)) {
      if (recorderName === "reportDiagnosticSinkFailure") return true;
      if (current.arguments.some((argument) => expressionReferencesIdentifier(
        argument,
        caughtName,
      ))) return true;
    }
    if (ts.isCallExpression(current.expression)) {
      const handlerName = trustedRecorderName(
        current.expression.expression,
        trustedRecorders,
      );
      if (handlerName && FAILURE_RECORDER_NAMES.has(handlerName)
        && current.arguments.some((argument) => expressionReferencesIdentifier(
          argument,
          caughtName,
        ))) return true;
    }
    return current.arguments.some((argument) => expressionIsCurrentFailureRecorder(
      argument,
      caughtName,
      trustedRecorders,
    ));
  }
  if (ts.isObjectLiteralExpression(current)) {
    return current.properties.some((property) => {
      if (ts.isSpreadAssignment(property)) {
        return expressionIsCurrentFailureRecorder(property.expression, caughtName, trustedRecorders);
      }
      if (ts.isPropertyAssignment(property)) {
        return expressionIsCurrentFailureRecorder(property.initializer, caughtName, trustedRecorders);
      }
      return false;
    });
  }
  if (ts.isBinaryExpression(current)) {
    if (expressionIsCurrentFailureRecorder(current.left, caughtName, trustedRecorders)) return true;
    const conditionalRight = current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || current.operatorToken.kind === ts.SyntaxKind.BarBarToken
      || current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
    return !conditionalRight
      && expressionIsCurrentFailureRecorder(current.right, caughtName, trustedRecorders);
  }
  if (ts.isConditionalExpression(current)) {
    return expressionIsCurrentFailureRecorder(current.condition, caughtName, trustedRecorders)
      || (
        expressionIsCurrentFailureRecorder(current.whenTrue, caughtName, trustedRecorders)
        && expressionIsCurrentFailureRecorder(current.whenFalse, caughtName, trustedRecorders)
      );
  }
  if (ts.isArrayLiteralExpression(current)) {
    return current.elements.some((element) => expressionIsCurrentFailureRecorder(
      element,
      caughtName,
      trustedRecorders,
    ));
  }
  return false;
}

function expressionReferencesIdentifier(root, name) {
  let found = false;
  const walk = (node) => {
    if (found) return;
    if (node !== root && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isIdentifier(node) && node.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return found;
}

function promiseRejectionHandler(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  if (node.expression.name.text === "catch") return node.arguments[0] ?? null;
  if (node.expression.name.text === "then") return node.arguments[1] ?? null;
  return null;
}

function promiseRejectionOperation(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return "unknown.operation";
  const name = underlyingPromiseOperation(node.expression.expression);
  return SAFE_OPERATION.test(name) ? name : "unknown.operation";
}

function isEagerPromiseInvocation(node, eagerPromiseWrappers) {
  return eagerInvocation(node, eagerPromiseWrappers) !== null;
}

function eagerPromiseOperation(node, eagerPromiseWrappers) {
  const invocation = eagerInvocation(node, eagerPromiseWrappers);
  return invocation ? underlyingPromiseOperation(invocation) : "unknown.operation";
}

function collectEagerPromiseWrappers(sourceFile) {
  const wrappers = new Map();
  visit(sourceFile, (node) => {
    let name = null;
    let functionLike = null;
    if (ts.isFunctionDeclaration(node) && node.name) {
      name = node.name.text;
      functionLike = node;
    } else if (ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      name = node.name.text;
      functionLike = node.initializer;
    }
    if (!name || !functionLike?.body) return;
    const resolvedBindings = collectNodes(functionLike.body, (candidate) => (
      ts.isCallExpression(candidate)
      && staticExpressionName(candidate.expression) === "Promise.resolve"
      && candidate.arguments.length > 0
    )).flatMap((candidate) => (
      promiseWrapperBinding(candidate.arguments[0], functionLike.parameters) ?? []
    ));
    if (resolvedBindings.length > 0) wrappers.set(name, resolvedBindings);
  });
  return wrappers;
}

function promiseWrapperBinding(expression, parameters) {
  for (const [index, parameter] of parameters.entries()) {
    const binding = bindingPath(expression, parameter.name);
    if (binding) return { index, path: binding };
  }
  return null;
}

function bindingPath(expression, parameterName) {
  if (ts.isIdentifier(parameterName)) {
    if (ts.isIdentifier(expression) && expression.text === parameterName.text) return [];
    if (ts.isPropertyAccessExpression(expression)) {
      const parent = bindingPath(expression.expression, parameterName);
      return parent ? [...parent, expression.name.text] : null;
    }
    return null;
  }
  if (!ts.isObjectBindingPattern(parameterName) || !ts.isIdentifier(expression)) return null;
  return objectBindingIdentifierPath(parameterName, expression.text);
}

function objectBindingIdentifierPath(pattern, identifier) {
  for (const element of pattern.elements) {
    const property = element.propertyName ?? element.name;
    const propertyText = ts.isIdentifier(property) || ts.isStringLiteral(property)
      ? property.text
      : null;
    if (propertyText === null) continue;
    if (ts.isIdentifier(element.name) && element.name.text === identifier) {
      return [propertyText];
    }
    if (ts.isObjectBindingPattern(element.name)) {
      const nested = objectBindingIdentifierPath(element.name, identifier);
      if (nested) return [propertyText, ...nested];
    }
  }
  return null;
}

function eagerInvocation(node, eagerPromiseWrappers) {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return null;
  if (staticExpressionName(node.expression) === "Promise.resolve") {
    return ts.isCallExpression(node.arguments[0]) ? node.arguments[0] : null;
  }
  const bindings = eagerPromiseWrappers.get(staticExpressionName(node.expression)) ?? [];
  for (const binding of bindings) {
    const argument = node.arguments[binding.index];
    const value = argument && expressionAtObjectPath(argument, binding.path);
    if (value && ts.isCallExpression(value)) return value;
  }
  return null;
}

function expressionAtObjectPath(expression, parts) {
  if (parts.length === 0) return expression;
  if (!ts.isObjectLiteralExpression(expression)) return null;
  const [head, ...tail] = parts;
  for (const property of expression.properties) {
    const name = propertyNameText(property.name);
    if (name !== head) continue;
    if (ts.isPropertyAssignment(property)) return expressionAtObjectPath(property.initializer, tail);
    if (ts.isShorthandPropertyAssignment(property)) {
      return tail.length === 0 ? property.name : null;
    }
  }
  return null;
}

function propertyNameText(name) {
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    ? name.text
    : null;
}

function productionSourceFiles(root) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) {
          pending.push(path.join(current, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(extension)) continue;
      if (entry.name.endsWith(".d.ts") || TEST_FILE.test(entry.name) || GENERATED_FILE.test(entry.name)) {
        continue;
      }
      files.push(path.join(current, entry.name));
    }
  }
  return files.sort((left, right) => left.localeCompare(right, "en"));
}

function isProductionSourcePath(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment.toLowerCase()))) return false;
  const name = segments.at(-1) ?? "";
  const extension = path.posix.extname(name).toLowerCase();
  return SOURCE_EXTENSIONS.has(extension)
    && !name.endsWith(".d.ts")
    && !TEST_FILE.test(name)
    && !GENERATED_FILE.test(name);
}

function collectAnnotations(sourceFile, text, statements) {
  const annotations = [];
  const seen = new Set();
  const nodes = collectNodes(sourceFile, () => true).sort(
    (left, right) => nodeWidth(left) - nodeWidth(right)
      || left.getStart(sourceFile) - right.getStart(sourceFile),
  );
  for (const node of nodes) {
    const start = node.getStart(sourceFile);
    const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
    for (const range of ranges) {
      if (range.kind !== ts.SyntaxKind.SingleLineCommentTrivia || seen.has(range.pos)) continue;
      const raw = text.slice(range.pos, range.end);
      const match = raw.match(BEST_EFFORT_ANNOTATION);
      if (!match || text.slice(range.end, start).trim().length > 0) continue;
      const statement = nearestStatement(node)
        ?? statements.find((candidate) => containsNode(candidate, node))
        ?? sourceFile;
      seen.add(range.pos);
      annotations.push({
        offset: range.pos,
        reason: match[1]?.trim() ?? "",
        statement,
      });
    }
  }
  return annotations.sort((left, right) => left.offset - right.offset);
}

function degradesCaughtLocalApiCode(catchClause) {
  const caughtName = catchClause.variableDeclaration?.name;
  if (!caughtName || !ts.isIdentifier(caughtName)) return false;
  let degradation = false;
  visit(catchClause.block, (node) => {
    if (!ts.isConditionalExpression(node)) return;
    const descendants = collectNodes(node, () => true);
    const hasInstanceOf = descendants.some((candidate) => ts.isBinaryExpression(candidate)
      && candidate.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
      && ts.isIdentifier(candidate.left)
      && candidate.left.text === caughtName.text
      && ts.isIdentifier(candidate.right)
      && candidate.right.text === "LocalApiError");
    const hasCodeRead = descendants.some((candidate) => ts.isPropertyAccessExpression(candidate)
      && ts.isIdentifier(candidate.expression)
      && candidate.expression.text === caughtName.text
      && candidate.name.text === "code");
    if (hasInstanceOf && hasCodeRead) degradation = true;
  });
  return degradation;
}

function findGenericFixedCopy(block) {
  let result = null;
  visit(block, (node) => {
    if (result || !ts.isCallExpression(node)) return;
    const name = staticExpressionName(node.expression).split(".").at(-1) ?? "";
    if (!/^(?:(?:set|show|push|add|update).*(?:error|failure|message|toast|notice)|toast|notify)$/iu.test(name)) {
      return;
    }
    const literal = node.arguments.flatMap((argument) => ts.isCallExpression(argument)
      ? []
      : collectNodes(
        argument,
        (candidate) => ts.isStringLiteral(candidate) || ts.isNoSubstitutionTemplateLiteral(candidate),
      )).find((candidate) => GENERIC_FAILURE_COPY.test(candidate.text));
    if (literal) result = literal;
  });
  return result;
}

function isPromiseCatchCall(node) {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "catch";
}

function isEmptyPromiseCatch(call) {
  const handler = call.arguments[0];
  if (!handler || (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler))) return false;
  if (ts.isBlock(handler.body)) {
    if (handler.body.statements.length === 0) return true;
    if (handler.body.statements.length !== 1) return false;
    const statement = handler.body.statements[0];
    return ts.isReturnStatement(statement)
      && (!statement.expression || isIgnoredExpression(statement.expression));
  }
  return isIgnoredExpression(handler.body);
}

function isEarlyRejectionObserver(call) {
  // A discarded catch may observe rejection early while the original Promise
  // remains the operation's result. Only prove this in a straight-line function
  // body: a preceding operation may fail, but no successful exit can skip await.
  const receiver = call.expression.expression;
  const statement = call.parent;
  if (!ts.isIdentifier(receiver) || !ts.isExpressionStatement(statement)) return false;
  const body = statement.parent;
  if (!ts.isBlock(body) || !ts.isFunctionLike(body.parent) || body.parent.body !== body
    || body.parent.asteriskToken
    || !body.parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
    return false;
  }
  const statements = body.statements;
  const observerIndex = statements.indexOf(statement);
  const declarationStatement = statements.slice(0, observerIndex).find((candidate) => (
    ts.isVariableStatement(candidate)
      && (candidate.declarationList.flags & ts.NodeFlags.Const) !== 0
      && candidate.declarationList.declarations.some((declaration) => (
        ts.isIdentifier(declaration.name) && declaration.name.text === receiver.text
          && declaration.initializer && ts.isCallExpression(declaration.initializer)
      ))
  ));
  if (!declarationStatement) return false;
  const declaration = declarationStatement.declarationList.declarations.find(
    (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === receiver.text,
  );
  if (!resolvesToTrustedBinding(receiver, new Set([declaration.name]))) return false;
  for (const following of statements.slice(observerIndex + 1)) {
    if (ts.isExpressionStatement(following)
      && ts.isAwaitExpression(following.expression)
      && ts.isIdentifier(following.expression.expression)
      && following.expression.expression.text === receiver.text
      && resolvesToTrustedBinding(following.expression.expression, new Set([declaration.name]))) {
      return true;
    }
    // Branches, loops, return and try/finally require control-flow analysis. Keep
    // reporting those instead of treating a merely present await as propagation.
    if (!ts.isExpressionStatement(following) && !ts.isVariableStatement(following)) return false;
  }
  return false;
}

function isIgnoredExpression(node) {
  return node.kind === ts.SyntaxKind.UndefinedKeyword
    || node.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(node) && node.text === "undefined")
    || (ts.isVoidExpression(node) && isZeroLiteral(node.expression));
}

function isZeroLiteral(node) {
  return ts.isNumericLiteral(node) && node.text === "0";
}

function isBestEffortRecorderCall(node, trustedRecorders) {
  if (!ts.isCallExpression(node)) return false;
  const name = trustedRecorderName(node.expression, trustedRecorders);
  return name !== null && BEST_EFFORT_RECORDER_NAMES.has(name);
}

function collectTrustedRecorderBindings(
  sourceFile,
  relativePath,
  trustedInjectedRecorderParameters,
) {
  const bindings = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)
      || !ts.isStringLiteral(statement.moduleSpecifier)
      || !statement.importClause?.namedBindings
      || !ts.isNamedImports(statement.importClause.namedBindings)) continue;
    const allowed = recorderNamesForModule(statement.moduleSpecifier.text, relativePath);
    for (const element of statement.importClause.namedBindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (allowed.has(imported)) {
        addTrustedBinding(bindings, element.name.text, imported, element.name);
      }
    }
  }
  for (const name of LOCAL_RECORDER_FILES.get(relativePath) ?? []) {
    addTrustedBinding(
      bindings,
      name,
      name,
      findTopLevelBindingDeclaration(sourceFile, name),
    );
  }
  const injected = trustedInjectedRecorderParameters.get(relativePath);
  if (injected) {
    visit(sourceFile, (node) => {
      if (!ts.isParameter(node)) return;
      const owner = topLevelFunctionName(node.parent, sourceFile);
      for (const [localName, contract] of injected) {
        if (!owner || !contract.owners.has(owner)) continue;
        const declaration = bindingIdentifierDeclaration(node.name, localName);
        if (declaration) {
          addTrustedBinding(bindings, localName, contract.recorderName, declaration);
        }
      }
    });
  }
  return bindings;
}

function addTrustedBinding(bindings, localName, recorderName, declaration) {
  const existing = bindings.get(localName);
  if (existing && existing.name !== recorderName) {
    throw new Error(`Conflicting trusted recorder binding for ${localName}.`);
  }
  if (existing) {
    existing.declarations.add(declaration);
    return;
  }
  bindings.set(localName, { declarations: new Set([declaration]), name: recorderName });
}

function findTopLevelBindingDeclaration(sourceFile, name) {
  for (const statement of sourceFile.statements) {
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
      && statement.name?.text === name) return statement.name;
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (bindingNameContains(declaration.name, name)) return declaration.name;
    }
  }
  return sourceFile;
}

function isInsideTrustedRecorderImplementation(node, sourceFile, relativePath, construct) {
  const implementations = construct === "promise"
    ? TRUSTED_TERMINAL_PROMISE_IMPLEMENTATIONS
    : TRUSTED_TERMINAL_CATCH_IMPLEMENTATIONS;
  const terminalRecorders = implementations.get(relativePath);
  if (!terminalRecorders) return false;
  for (let current = node.parent; current && current !== sourceFile; current = current.parent) {
    if (!ts.isFunctionLike(current)) continue;
    const owner = topLevelFunctionName(current, sourceFile);
    if (owner === null) return false;
    const allowedCallees = terminalRecorders.get(owner);
    if (!allowedCallees) return false;
    return construct === "catch"
      ? isExactTerminalStaticSinkCatch(node, allowedCallees)
      : isExactTerminalPromiseFallback(node, allowedCallees);
  }
  return false;
}

function isExactTerminalStaticSinkCatch(node, allowedCallees) {
  if (!ts.isCatchClause(node)
    || node.variableDeclaration
    || node.block.statements.length !== 0
    || !ts.isTryStatement(node.parent)) return false;
  const calls = collectExecutedNodes(node.parent.tryBlock, ts.isCallExpression);
  return calls.length === 1 && allowedCallees.has(staticExpressionName(calls[0].expression));
}

function isExactTerminalPromiseFallback(node, allowedCallees) {
  const handler = promiseRejectionHandler(node);
  if (!handler
    || (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler))
    || handler.parameters.length !== 0) return false;
  const expression = ts.isBlock(handler.body)
    && handler.body.statements.length === 1
    && ts.isExpressionStatement(handler.body.statements[0])
    ? handler.body.statements[0].expression
    : handler.body;
  return ts.isCallExpression(expression)
    && allowedCallees.has(staticExpressionName(expression.expression));
}

function collectExecutedNodes(root, predicate) {
  const found = [];
  const walk = (node) => {
    if (node !== root && ts.isFunctionLike(node)) return;
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, walk);
  };
  walk(root);
  return found;
}

function topLevelFunctionName(functionLike, sourceFile) {
  if (ts.isFunctionDeclaration(functionLike)
    && functionLike.name
    && functionLike.parent === sourceFile
    && findTopLevelBindingDeclaration(sourceFile, functionLike.name.text) === functionLike.name) {
    return functionLike.name.text;
  }
  if ((ts.isArrowFunction(functionLike) || ts.isFunctionExpression(functionLike))
    && ts.isVariableDeclaration(functionLike.parent)
    && functionLike.parent.initializer === functionLike
    && ts.isIdentifier(functionLike.parent.name)
    && findTopLevelBindingDeclaration(sourceFile, functionLike.parent.name.text)
      === functionLike.parent.name) {
    return functionLike.parent.name.text;
  }
  return null;
}

function recorderNamesForModule(moduleSpecifier, relativePath) {
  const normalized = moduleSpecifier.replaceAll("\\", "/");
  if (!normalized.startsWith(".")) return new Set();
  const importer = relativePath.replaceAll("\\", "/");
  const resolved = path.posix
    .normalize(path.posix.join(path.posix.dirname(importer), normalized))
    .replace(/\.[cm]?[jt]sx?$/u, "");
  if (resolved === "apps/desktop/src/platform/error-diagnostics") {
    return new Set([
      "recordBestEffortFailure",
      "recordBestEffortFailureHandler",
      "recordBestEffortFailureOrNullHandler",
      "recordFailure",
      "recordFailureHandler",
      "recordFailureOrNullHandler",
      "recordLocalApiFailure",
      "recordStructuredFailure",
      "recordUnexpectedFailure",
    ]);
  }
  if (resolved === "apps/desktop/electron/best-effort-diagnostics") {
    return new Set(["recordElectronBestEffortFailure"]);
  }
  if (resolved === "apps/desktop/electron/native-operation-failure") {
    return new Set(["createNativeOperationFailure"]);
  }
  if (resolved === "apps/desktop/electron/error-log") {
    return new Set(["reportDiagnosticSinkFailure"]);
  }
  return new Set();
}

function trustedRecorderName(expression, trustedRecorders) {
  if (!ts.isIdentifier(expression)) return null;
  const binding = trustedRecorders.get(expression.text);
  if (!binding || !resolvesToTrustedBinding(expression, binding.declarations)) return null;
  return binding.name;
}

function resolvesToTrustedBinding(identifier, trustedDeclarations) {
  const name = identifier.text;
  for (let current = identifier.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current)) {
      const matchingParameter = current.parameters.find(
        (parameter) => bindingNameContains(parameter.name, name),
      );
      if (matchingParameter) {
        const declaration = bindingIdentifierDeclaration(matchingParameter.name, name);
        return Boolean(declaration && trustedDeclarations.has(declaration));
      }
      if (current.name && ts.isIdentifier(current.name) && current.name.text === name) {
        return trustedDeclarations.has(current.name);
      }
    }
    if (ts.isCatchClause(current)
      && current.variableDeclaration
      && bindingNameContains(current.variableDeclaration.name, name)) {
      return trustedDeclarations.has(current.variableDeclaration.name);
    }
    if (ts.isBlock(current) || ts.isSourceFile(current)) {
      const matchingDeclaration = scopeStatementDeclaration(
        current.statements,
        name,
      );
      if (matchingDeclaration) return trustedDeclarations.has(matchingDeclaration);
    }
  }
  return true;
}

function scopeStatementDeclaration(statements, name) {
  for (const statement of statements) {
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
      && statement.name?.text === name) return statement.name;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (bindingNameContains(declaration.name, name)) return declaration.name;
      }
    }
    if (ts.isImportDeclaration(statement)
      && statement.importClause?.namedBindings
      && ts.isNamedImports(statement.importClause.namedBindings)) {
      for (const element of statement.importClause.namedBindings.elements) {
        if (element.name.text === name) return element.name;
      }
    }
  }
  return null;
}

function bindingNameContains(bindingName, name) {
  if (ts.isIdentifier(bindingName)) return bindingName.text === name;
  return bindingName.elements.some((element) => (
    !ts.isOmittedExpression(element) && bindingNameContains(element.name, name)
  ));
}

function bindingIdentifierDeclaration(bindingName, name) {
  if (ts.isIdentifier(bindingName)) return bindingName.text === name ? bindingName : null;
  for (const element of bindingName.elements) {
    if (ts.isOmittedExpression(element)) continue;
    const declaration = bindingIdentifierDeclaration(element.name, name);
    if (declaration) return declaration;
  }
  return null;
}

function recorderOperation(call) {
  const argument = call.arguments[0];
  return isSafeOperationLiteral(argument) ? argument.text : "unsafe.operation";
}

function isSafeOperationLiteral(node) {
  return Boolean(
    node
    && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    && SAFE_OPERATION.test(node.text),
  );
}

function annotationHasRecorder(annotation, recorderCalls) {
  return recorderCalls.some((call) => containsNode(annotation.statement, call));
}

function nearestContainingAnnotation(node, annotations) {
  return annotations
    .filter((annotation) => containsNode(annotation.statement, node))
    .sort((left, right) => nodeWidth(left.statement) - nodeWidth(right.statement))[0] ?? null;
}

function containsNode(parent, child) {
  return parent.pos <= child.pos && parent.end >= child.end;
}

function nodeWidth(node) {
  return node.end - node.pos;
}

function inferCatchOperation(catchClause, sourceFile) {
  const tryStatement = catchClause.parent;
  return ts.isTryStatement(tryStatement)
    ? inferOperation(tryStatement.tryBlock, sourceFile)
    : "unknown.operation";
}

function inferOperation(node, sourceFile) {
  let operation = "unknown.operation";
  visit(node, (candidate) => {
    if (operation !== "unknown.operation" || !ts.isCallExpression(candidate)) return;
    const name = staticExpressionName(candidate.expression);
    if (SAFE_OPERATION.test(name)) operation = name;
  });
  return operation;
}

function promiseCatchOperation(call) {
  const name = underlyingPromiseOperation(call.expression.expression);
  return SAFE_OPERATION.test(name) ? name : "unknown.operation";
}

function underlyingPromiseOperation(node) {
  if (!ts.isCallExpression(node)) return staticExpressionName(node);
  const callee = staticExpressionName(node.expression);
  if (callee === "Promise.resolve") {
    const resolved = node.arguments[0];
    return resolved && ts.isCallExpression(resolved)
      ? underlyingPromiseOperation(resolved)
      : callee;
  }
  if (ts.isPropertyAccessExpression(node.expression)
    && (node.expression.name.text === "then" || node.expression.name.text === "finally")) {
    return underlyingPromiseOperation(node.expression.expression);
  }
  return callee;
}

function staticExpressionName(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (node.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isPropertyAccessExpression(node)) {
    const parent = staticExpressionName(node.expression);
    return parent ? `${parent}.${node.name.text}` : node.name.text;
  }
  return "";
}

function nearestStatement(node) {
  let current = node;
  while (current && !ts.isStatement(current)) current = current.parent;
  return current ?? null;
}

function collectNodes(root, predicate) {
  const matches = [];
  visit(root, (node) => {
    if (predicate(node)) matches.push(node);
  });
  return matches;
}

function visit(root, visitor) {
  const walk = (node) => {
    visitor(node);
    ts.forEachChild(node, walk);
  };
  walk(root);
}

function makeViolation(sourceFile, relativePath, offset, ruleId, construct, operation) {
  return {
    ruleId,
    path: relativePath,
    line: sourceFile.getLineAndCharacterOfPosition(offset).line + 1,
    construct,
    operation: SAFE_OPERATION.test(operation) ? operation : "unknown.operation",
  };
}

function deduplicateViolations(violations) {
  const seen = new Set();
  return violations.filter((violation) => {
    const key = `${violation.ruleId}:${violation.path}:${violation.line}:${violation.construct}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function compareViolation(left, right) {
  return left.path.localeCompare(right.path, "en")
    || left.line - right.line
    || left.ruleId.localeCompare(right.ruleId, "en");
}

function scriptKind(filePath) {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".ts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function runCli() {
  const root = path.resolve(process.argv[2] ?? ".");
  const violations = scanErrorSurfaces(root);
  const auditPath = path.join(
    root,
    "scripts/governance/error-surfaces/error-surface-audit.json",
  );
  const auditProblems = fs.existsSync(auditPath)
    ? validateErrorSurfaceAudit(root, JSON.parse(fs.readFileSync(auditPath, "utf8")))
    : [`audit file is missing: ${path.relative(root, auditPath).split(path.sep).join("/")}`];
  for (const violation of violations) {
    console.error(
      `${violation.ruleId}:${violation.path}:${violation.line}:${violation.construct}:${violation.operation}`,
    );
  }
  for (const problem of auditProblems) console.error(`CW-ERROR-AUDIT:${problem}`);
  if (violations.length > 0 || auditProblems.length > 0) process.exitCode = 1;
  else console.log("Structured error-surface policy passed.");
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runCli();
