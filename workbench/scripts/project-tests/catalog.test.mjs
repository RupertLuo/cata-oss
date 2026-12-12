import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  PROJECT_TEST_PROFILES,
  catalogDigest,
  loadCatalog,
  validateCatalog,
} from "./catalog.mjs";
import { main, parseCliArgs, readSourceSnapshot } from "./cli.mjs";

const execFileAsync = promisify(execFile);

test("the project source catalog validates its stable machine contract", async () => {
  const catalog = await loadCatalog();

  assert.deepEqual(catalog.profiles, PROJECT_TEST_PROFILES);
  assert.equal(catalog.schemaVersion, 2);
  assert.equal(catalog.suites.length, 43);
  assert.equal(new Set(catalog.suites.map(({ id }) => id)).size, catalog.suites.length);
  assert.equal(catalog.suites.filter(({ adapter }) => adapter === "cargo-test").length, 29);
  assert.match(catalogDigest(catalog), /^[a-f0-9]{64}$/u);
  const loopbackSuites = new Set([
    "electron-loopback-contracts",
    "rust-broker-reports-loopback",
    "rust-local-api-loopback",
    "rust-core-service-loopback-targets",
    "rust-core-service-loopback-broker-reports",
    "rust-core-service-loopback-rss-poller",
    "rust-core-service-loopback-wechat-auth",
    "rust-core-service-loopback-wechat-poller",
    "rust-release-runtime-loopback-targets",
    "rust-release-runtime-loopback-dev-update",
    "rust-selected-channel-loopback-targets",
    "rust-selected-channel-loopback-rss-client",
    "rust-selected-channel-loopback-rss-service",
  ]);
  for (const suite of catalog.suites) {
    assert.equal(suite.resultPolicy.retry, 0);
    assert.equal(suite.resultPolicy.allowSkip, false);
    assert.deepEqual(
      suite.qualification.targets,
      suite.id.startsWith("windows-") ? ["win32-x64"] : ["darwin-arm64", "win32-x64"],
    );
    assert.deepEqual(
      suite.qualification.capabilities,
      loopbackSuites.has(suite.id) ? ["loopback-listener"] : [],
    );
    assert.ok(suite.doesNotProve.length > 0);
  }
  assert.deepEqual(
    catalog.suites.filter(({ sourceComplete }) => !sourceComplete).map(({ id }) => id),
    [
      "rust-runtime-client-real-app-server",
      "rust-release-runtime-real-release",
      "source-performance-validation",
      "windows-install-verifier-task",
      "windows-install-verifier-worker",
      "windows-signing-runner-task",
      "windows-desktop-runtime-path",
    ],
  );
  assert.deepEqual(
    catalog.suitesById.get("electron-contracts").entry.args,
    ["--test", "--test-reporter=tap", "--test-concurrency=1"],
  );
  assert.deepEqual(
    catalog.suitesById.get("development-tools").entry.args,
    ["--test", "--test-reporter=tap"],
  );
  assert.deepEqual(catalog.suitesById.get("electron-contracts").qualification.targetSkips, [
    {
      target: "win32-x64",
      testNames: [
        "temporary collection rejects a retargeted root alias",
        "a customer empty directory created in the completion window is never replaced or cleaned",
        "a replacement after file reservation receives no diagnostic bytes",
        "rejects a retargeted parent alias and retains only the original incomplete reservation",
        "uses a mode-restricted file on POSIX",
        "hardens an existing valid preferences file to owner-only permissions",
        "permission-denied storage drops diagnostics without changing the caller",
        "export rejects an ancestor symlink retarget without publishing to the new target",
        "E2E rejects a symlinked temporary-root proof",
        "E2E rejects a symlinked data root",
        "mock development rejects a symlink root before writing through it",
        "keeps a redacted Local Backend stderr log a packaged build can be diagnosed from",
        "refuses to append through a symlinked active Local Backend log",
        "refuses to append to a hardlinked active Local Backend log",
        "stops Local Backend log writes at the byte capacity without rotating",
        "leaves a symlinked previous Local Backend log untouched and remains bounded",
        "rejects a symlinked app-data ancestor without creating a log in its target",
        "drops an append when the bound app-data parent is retargeted",
        "capacity handling never mutates an existing previous generation",
        "capacity handling never renames the current generation",
        "drops an oversized Local Backend diagnostic instead of exceeding the log bound",
        "never deletes bytes written through an open source file descriptor after quarantine",
      ],
    },
  ]);
  assert.deepEqual(catalog.suitesById.get("development-tools").qualification.targetSkips, [
    {
      target: "win32-x64",
      testNames: [
        "macOS launcher has valid Bash syntax",
        "macOS launcher documents its read-only check mode",
        "macOS launcher compares its 13.5 floor numerically",
        "refuses symlink input and never clobbers an output directory",
        "preserves a replacement output directory and leaves displaced incomplete output unreadable",
        "writes through reserved handles when the analyzer output path is replaced",
        "analyzer rejects a retargeted output-parent alias",
      ],
    },
  ]);
  assert.equal(
    catalog.suitesById.get("rust-core-service").resultPolicy.timeoutMs,
    300000,
  );
  const coreLibtestArgs = catalog.suitesById.get("rust-core-service").entry.args
    .slice(catalog.suitesById.get("rust-core-service").entry.args.indexOf("--") + 1);
  assert.deepEqual(coreLibtestArgs, [
    "--skip",
    "research_repository::broker_reports::tests",
    "--skip",
    "selected_channel::rss::poller::tests",
    "--skip",
    "selected_channel::wechat::auth::tests",
    "--skip",
    "core_port_serves_a_real_profile_to_the_wechat_tab",
  ]);
  assert.deepEqual(
    coreLibtestArgs.filter((_value, index) => index % 2 === 0),
    ["--skip", "--skip", "--skip", "--skip"],
    "the primary Core suite must not carry a positive libtest filter",
  );
  assert.ok(catalog.suitesById.get("rust-core-service").entry.testPatterns.includes(
    "crates/core-service/tests/meeting_storage_escape.rs",
  ));
  assert.deepEqual(
    catalog.suitesById.get("rust-core-service-loopback-wechat-poller").entry.testPatterns,
    ["crates/core-service/tests/wechat_subscription_poller.rs"],
  );
  assert.deepEqual(catalog.suitesById.get("rust-migration-support").entry.args, [
    "test", "--locked", "-p", "migration-support",
  ]);
  assert.deepEqual(catalog.suitesById.get("rust-xlsx-sidecar").entry.args, [
    "test", "--locked", "-p", "xlsx-sidecar",
  ]);
  assert.ok(catalog.suitesById.get("development-tools").entry.testPatterns.includes(
    "scripts/release/local/*.test.mjs",
  ));
  assert.ok(catalog.suitesById.get("development-tools").sourceScopes.includes("scripts/**"));
  assert.ok(catalog.suitesById.get("rust-runtime-client").entry.args.join(" ").includes(
    "--skip host_owned_runtime_carrier",
  ));
  for (const [suiteId, packageName] of [
    ["office-docs", "@genoffice/docs"],
    ["office-sheets", "@genoffice/sheets"],
    ["office-slides", "@genoffice/slides"],
  ]) {
    assert.deepEqual(catalog.suitesById.get(suiteId).entry.args, [
      "--filter", packageName, "exec", "vitest", "run", "--reporter=json",
    ]);
  }
  assert.deepEqual(catalog.suitesById.get("rust-local-api").entry.excludeTestPatterns, [
    "crates/local-api/tests/server.rs",
  ]);
  assert.deepEqual(catalog.suitesById.get("rust-local-api-loopback").entry.testPatterns, [
    "crates/local-api/tests/server.rs",
  ]);
  assert.ok(catalog.suitesById.get("rust-local-api").selectionEdges.includes(
    "rust-local-api-loopback",
  ));
});

test("the catalog JSON schema and runtime validator reject contract drift", async () => {
  const schema = JSON.parse(
    await readFile(new URL("./catalog.schema.json", import.meta.url), "utf8"),
  );
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schemaVersion.const, 2);
  assert.equal(schema.$defs.suite.additionalProperties, false);
  assert.ok(schema.$defs.qualification.required.includes("capabilities"));
  assert.ok(schema.$defs.qualification.properties.targetSkips);
  assert.ok(schema.$defs.suite.required.includes("sourceComplete"));
  assert.ok(schema.$defs.entry.properties.excludeTestPatterns);
  const catalogSource = JSON.parse(
    await readFile(new URL("./catalog.json", import.meta.url), "utf8"),
  );
  for (const key of Object.keys(catalogSource)) {
    assert.ok(schema.properties[key], `schema must declare catalog property ${key}`);
  }
  assert.equal(schema.properties.$schema.const, catalogSource.$schema);

  const catalog = await loadCatalog();
  const plainCatalog = JSON.parse(JSON.stringify(catalog, (key, value) => key === "suitesById" ? undefined : value));
  assert.throws(
    () => validateCatalog({ ...plainCatalog, unexpected: true }),
    /unknown field unexpected/u,
  );
  assert.throws(
    () => validateCatalog({ ...plainCatalog, suites: [...plainCatalog.suites, plainCatalog.suites[0]] }),
    /duplicate suite id/u,
  );
  assert.throws(
    () => validateCatalog({
      ...plainCatalog,
      suites: plainCatalog.suites.map((suite, index) => index === 0
        ? { ...suite, resultPolicy: { ...suite.resultPolicy, retry: 1 } }
        : suite),
    }),
    /retry must be zero/u,
  );
  assert.throws(
    () => validateCatalog({
      ...plainCatalog,
      suites: plainCatalog.suites.map((suite, index) => index === 0
        ? {
            ...suite,
            qualification: { ...suite.qualification, capabilities: ["unknown-capability"] },
          }
        : suite),
    }),
    /unsupported capability unknown-capability/u,
  );
  assert.throws(
    () => validateCatalog({
      ...plainCatalog,
      suites: plainCatalog.suites.map((suite, index) => index === 0
        ? { ...suite, sourceComplete: "yes" }
        : suite),
    }),
    /sourceComplete must be boolean/u,
  );
  assert.throws(
    () => validateCatalog({
      ...plainCatalog,
      suites: plainCatalog.suites.map((suite) => suite.id === "windows-install-verifier-task"
        ? { ...suite, sourceComplete: true }
        : suite),
    }),
    /sourceComplete cannot require/u,
  );
  assert.throws(
    () => validateCatalog({
      ...plainCatalog,
      suites: plainCatalog.suites.map((suite) => suite.id === "rust-local-api"
        ? {
            ...suite,
            qualification: {
              ...suite.qualification,
              targetSkips: [{ target: "win32-x64", testNames: ["not valid for Cargo"] }],
            },
          }
        : suite),
    }),
    /targetSkips requires node-test adapter/u,
  );
  assert.throws(
    () => validateCatalog({
      ...plainCatalog,
      suites: plainCatalog.suites.map((suite) => suite.id === "electron-contracts"
        ? {
            ...suite,
            qualification: {
              ...suite.qualification,
              targetSkips: [{ target: "linux-x64", testNames: ["unknown target"] }],
            },
          }
        : suite),
    }),
    /target must be declared/u,
  );
});

test("Rust suites share one exclusive target and keep producer-consumer edges", async () => {
  const catalog = await loadCatalog();
  const rustSuites = catalog.suites.filter(({ adapter }) => adapter === "cargo-test");
  for (const suite of rustSuites) {
    assert.deepEqual(suite.sharedResources, [
      { id: "cargo-target:workspace-default", access: "exclusive" },
    ]);
  }
  assert.deepEqual(
    catalog.suitesById.get("rust-protocol").selectionEdges,
    [
      "electron-contracts", "electron-loopback-contracts", "renderer-foundations",
      "renderer-products", "renderer-workbench", "rust-local-api", "rust-projections",
      "rust-runtime-client",
    ],
  );
  assert.ok(catalog.suitesById.get("rust-local-api").selectionEdges.includes("rust-core-service"));
});

test("the CLI defaults to planning and keeps source-complete execution approval explicit", async () => {
  const expectedQuickPlan = {
    profile: "quick",
    suiteIds: ["renderer-source"],
    testPaths: [],
    changedFiles: [],
    modules: [],
    attempt: 2,
    execute: false,
    allowSourceComplete: false,
    help: false,
  };
  const quickArgs = [
    "--profile", "quick", "--suite", "renderer-source", "--attempt", "2",
  ];
  assert.deepEqual(parseCliArgs(quickArgs), expectedQuickPlan);
  assert.deepEqual(parseCliArgs(["--", ...quickArgs]), expectedQuickPlan);
  assert.throws(() => parseCliArgs(["--", "--", ...quickArgs]), /unknown option --/u);
  assert.throws(() => parseCliArgs(["--profile", "quick", "--", "--attempt", "2"]), /unknown option --/u);
  assert.throws(() => parseCliArgs(["--", "--profile", "quick", "--unknown"]), /unknown option --unknown/u);
  assert.throws(() => parseCliArgs(["--profile", "quick", "--attempt", "0"]), /positive integer/u);
  assert.throws(
    () => parseCliArgs(["--profile", "source-complete", "--allow-source-complete"]),
    /only valid with --execute/u,
  );

  let executed = false;
  let errorText = "";
  const exitCode = await main([
    "--profile", "source-complete", "--execute", "--attempt", "1",
  ], {
    loadCatalog,
    readSourceSnapshot: async () => ({
      head: "9".repeat(40), dirty: false, fingerprint: "8".repeat(64),
    }),
    selectSuites: () => ({
      profile: "source-complete",
      requiresSourceCompleteApproval: true,
      approvalReason: "source-complete execution requires explicit approval",
      suites: [{ id: "synthetic" }],
    }),
    runProjectTestPlan: async () => { executed = true; },
    output: { write() {} },
    errorOutput: { write(value) { errorText += value; } },
  });
  assert.equal(exitCode, 1);
  assert.equal(executed, false);
  assert.equal(errorText, "project source test error: source-complete-approval-required\n");
});

test("the CLI does not expose unexpected error details", async () => {
  let errorText = "";
  const secret = "/Users/customer/private/token-secret";
  const exitCode = await main(["--profile", "quick"], {
    loadCatalog: async () => { throw new Error(secret); },
    output: { write() {} },
    errorOutput: { write(value) { errorText += value; } },
  });

  assert.equal(exitCode, 1);
  assert.equal(errorText, "project source test error: project-source-test-failed\n");
  assert.equal(errorText.includes(secret), false);
});

test("the CLI dry-run integrates the real catalog and selector without executing a suite", async () => {
  let outputText = "";
  let executed = false;
  const exitCode = await main([
    "--", "--profile", "quick", "--test", "scripts/project-tests/catalog.test.mjs",
  ], {
    readSourceSnapshot: async () => ({
      head: "9".repeat(40), dirty: true, fingerprint: "8".repeat(64),
    }),
    runProjectTestPlan: async () => { executed = true; },
    output: { write(value) { outputText += value; } },
    errorOutput: { write() {} },
  });

  assert.equal(exitCode, 0);
  assert.equal(executed, false);
  const evidence = JSON.parse(outputText);
  assert.equal(evidence.mode, "dry-run");
  assert.equal(evidence.snapshot.dirty, true);
  assert.equal(evidence.snapshot.fingerprint, "8".repeat(64));
  assert.deepEqual(evidence.plan.suites.map(({ id }) => id), ["development-tools"]);
  assert.deepEqual(evidence.plan.suites[0].command, {
    command: "node",
    args: ["--test", "--test-reporter=tap", "scripts/project-tests/catalog.test.mjs"],
    cwd: ".",
  });
});

test("execution requires an explicit attempt and refuses a ledger when source changes", async () => {
  assert.throws(
    () => parseCliArgs(["--profile", "quick", "--suite", "development-tools", "--execute"]),
    /explicit --attempt/u,
  );

  const before = { head: "9".repeat(40), dirty: true, fingerprint: "8".repeat(64) };
  const after = { ...before, fingerprint: "7".repeat(64) };
  let snapshotReads = 0;
  let ledgerWritten = false;
  let errorText = "";
  const exitCode = await main([
    "--profile", "quick", "--suite", "development-tools", "--execute", "--attempt", "3",
  ], {
    readSourceSnapshot: async () => snapshotReads++ === 0 ? before : after,
    selectSuites: () => ({
      profile: "quick",
      requiresSourceCompleteApproval: false,
      suites: [{ id: "development-tools" }],
    }),
    runProjectTestPlan: async () => ({
      status: "passed",
      exitCode: 0,
      countsByStatus: { passed: 1 },
      ledger: { schemaVersion: 1 },
    }),
    writeLedger: async () => { ledgerWritten = true; },
    output: { write() {} },
    errorOutput: { write(value) { errorText += value; } },
  });
  assert.equal(exitCode, 1);
  assert.equal(ledgerWritten, false);
  assert.equal(errorText, "project source test error: source-snapshot-changed\n");
});

test("a stable source snapshot permits the approved execution ledger", async () => {
  const snapshot = { head: "9".repeat(40), dirty: true, fingerprint: "8".repeat(64) };
  let ledgerWritten = false;
  let outputText = "";
  const exitCode = await main([
    "--profile", "quick", "--suite", "development-tools", "--execute", "--attempt", "4",
  ], {
    readSourceSnapshot: async () => snapshot,
    selectSuites: () => ({
      profile: "quick",
      requiresSourceCompleteApproval: false,
      suites: [{ id: "development-tools" }],
    }),
    runProjectTestPlan: async () => ({
      status: "passed",
      exitCode: 0,
      countsByStatus: { passed: 1 },
      ledger: { schemaVersion: 1 },
    }),
    writeLedger: async (_root, _path, ledger) => {
      ledgerWritten = ledger.schemaVersion === 1;
    },
    output: { write(value) { outputText += value; } },
    errorOutput: { write() {} },
  });
  assert.equal(exitCode, 0);
  assert.equal(ledgerWritten, true);
  assert.equal(JSON.parse(outputText).exitCode, 0);
});

test("source fingerprint changes with tracked and untracked worktree content", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "catalyst-project-source-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFileAsync("git", ["init"], { cwd: root });
  await writeFile(path.join(root, "tracked.txt"), "one\n", "utf8");
  await execFileAsync("git", ["add", "tracked.txt"], { cwd: root });
  await execFileAsync("git", [
    "-c", "user.name=Project Test", "-c", "user.email=project-test@example.invalid",
    "commit", "-m", "fixture",
  ], { cwd: root });

  const clean = await readSourceSnapshot(root);
  assert.equal(clean.dirty, false);
  assert.match(clean.fingerprint, /^[a-f0-9]{64}$/u);

  await writeFile(path.join(root, "tracked.txt"), "two\n", "utf8");
  const trackedChange = await readSourceSnapshot(root);
  assert.equal(trackedChange.dirty, true);
  assert.notEqual(trackedChange.fingerprint, clean.fingerprint);

  await writeFile(path.join(root, "untracked.txt"), "first\n", "utf8");
  const untrackedChange = await readSourceSnapshot(root);
  await writeFile(path.join(root, "untracked.txt"), "second\n", "utf8");
  const replacedUntracked = await readSourceSnapshot(root);
  assert.notEqual(untrackedChange.fingerprint, replacedUntracked.fingerprint);
});
