import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";

import { loadCatalog } from "./catalog.mjs";
import { selectSuites } from "./selector.mjs";

const catalog = await loadCatalog();

test("affected selects the TLS trust policy when a Rust client manifest changes", () => {
  for (const file of [
    "Cargo.toml",
    "crates/release-runtime/Cargo.toml",
    "crates/selected-channel/Cargo.toml",
    "crates/broker-reports/Cargo.toml",
    "crates/core-service/Cargo.toml",
  ]) {
    const plan = selectSuites(catalog, { profile: "affected", changedFiles: [file] });
    const suite = plan.suites.find(({ id }) => id === "development-tools");
    assert.ok(suite, `${file} must select the Rust TLS trust policy`);
    assert.ok(suite.command.args.includes(
      "scripts/governance/source-policy/network-routing-policy.test.mjs",
    ));
    assert.equal(plan.requiresSourceCompleteApproval, false);
  }
});

test("quick requires an explicit suite or exact test path and never uses the pnpm test trap", () => {
  assert.throws(() => selectSuites(catalog, { profile: "quick" }), /requires at least one/u);

  const direct = selectSuites(catalog, {
    profile: "quick",
    testPaths: ["apps/desktop/src/state/workbench-store.test.ts"],
  });
  assert.deepEqual(direct.selection.testPaths, ["apps/desktop/src/state/workbench-store.test.ts"]);
  assert.deepEqual(direct.suites.map((suite) => suite.id), ["renderer-foundations"]);
  assert.deepEqual(direct.suites[0].command, {
    command: "pnpm",
    args: [
      "exec",
      "vitest",
      "run",
      "--reporter=json",
      "src/state/workbench-store.test.ts",
    ],
    cwd: "apps/desktop",
  });
  assert.notDeepEqual(direct.suites[0].command.args.slice(0, 1), ["test"]);

  const suite = selectSuites(catalog, { profile: "quick", suiteIds: ["electron-contracts"] });
  assert.deepEqual(suite.suites.map((item) => item.id), ["electron-contracts"]);
  assert.deepEqual(suite.suites[0].command.args.slice(0, 3), ["--test", "--test-reporter=tap", "--test-concurrency=1"]);
  assert.ok(suite.suites[0].command.args.length > 2);
  assert.deepEqual(
    suite.suites[0].command.args.slice(2),
    [...suite.suites[0].command.args.slice(2)].sort(),
  );
  assert.deepEqual(
    suite.suites[0].qualification.targetSkips,
    catalog.suitesById.get("electron-contracts").qualification.targetSkips,
  );
  assert.notEqual(
    suite.suites[0].qualification.targetSkips,
    catalog.suitesById.get("electron-contracts").qualification.targetSkips,
  );
});

test("quick rejects ambiguous, unknown, and escaping paths", () => {
  assert.throws(
    () => selectSuites(catalog, { profile: "quick", testPaths: ["apps/desktop/src/state/store.test.ts"] }),
    /existing file/u,
  );
  assert.throws(
    () => selectSuites(catalog, { profile: "quick", testPaths: ["apps/desktop/src/state/event-contract.ts"] }),
    /does not identify a catalog test/u,
  );
  assert.throws(
    () => selectSuites(catalog, { profile: "quick", testPaths: ["../outside.test.mjs"] }),
    /repository-relative path/u,
  );
  assert.throws(
    () => selectSuites(catalog, { profile: "quick", suiteIds: ["missing"] }),
    /unknown suite/u,
  );
});

test("quick exposes proof boundaries and includes every restored Renderer owner", () => {
  for (const [path, owner] of [
    ["apps/desktop/src/docx-render-helpers.test.ts", "renderer-foundations"],
    ["apps/desktop/src/features/library/LibraryView.test.tsx", "renderer-products"],
    ["apps/desktop/src/features/library/useLibraryPreview.test.tsx", "renderer-products"],
  ]) {
    const plan = selectSuites(catalog, { profile: "quick", testPaths: [path] });
    assert.equal(plan.suites.length, 1);
    const suite = plan.suites[0];
    assert.equal(suite.id, owner);
    assert.deepEqual(suite.command.args.slice(4), [path.replace("apps/desktop/", "")]);
    assert.deepEqual(suite.proves, catalog.suitesById.get(owner).proves);
    assert.deepEqual(suite.doesNotProve, catalog.suitesById.get(owner).doesNotProve);
    assert.notEqual(suite.proves, catalog.suitesById.get(owner).proves);
  }
});

test("RSS client production changes include its direct loopback proof", () => {
  const plan = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["crates/selected-channel/src/rss/client.rs"],
  });
  assert.equal(plan.requiresSourceCompleteApproval, false);
  const suite = plan.suites.find(({ id }) => id === "rust-selected-channel-loopback-rss-client");
  assert.ok(suite);
  assert.deepEqual(suite.command.args.slice(-2), ["--lib", "rss::client::tests"]);
  assert.deepEqual(suite.qualification.capabilities, ["loopback-listener"]);
});

test("affected maps source scopes and rules, then follows selection edges transitively", () => {
  const plan = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["crates/protocol/src/lib.rs"],
  });
  assert.equal(plan.requiresSourceCompleteApproval, false);
  const ids = plan.suites.map((suite) => suite.id);
  for (const id of [
    "renderer-foundations", "renderer-workbench", "renderer-products", "electron-contracts",
    "electron-loopback-contracts", "rust-protocol", "rust-runtime-client", "rust-core-service",
    "rust-local-api", "rust-projections",
  ]) assert.ok(ids.includes(id), `affected protocol selection includes ${id}`);
  assert.ok(!ids.includes("rust-runtime-client-real-app-server"));
  assert.match(
    plan.suites.find((suite) => suite.id === "rust-core-service").reasons.join(" "),
    /selection-edge:/u,
  );
});

test("affected expands Renderer changes to stable responsibility partitions", () => {
  const plan = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["apps/desktop/src/state/event-contract.ts"],
  });
  assert.deepEqual(plan.suites.slice(0, 3).map(({ id }) => id), [
    "renderer-foundations", "renderer-workbench", "renderer-products",
  ]);
  const renderer = plan.suites.find((suite) => suite.id === "renderer-foundations");
  assert.deepEqual(renderer.command.args.slice(0, 4), ["exec", "vitest", "run", "--reporter=json"]);
  assert.equal(renderer.command.cwd, "apps/desktop");
  assert.ok(renderer.command.args.includes("src/state/workbench-store.test.ts"));

  const configurationPlan = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["apps/desktop/vite.config.ts"],
  });
  assert.deepEqual(
    configurationPlan.suites.filter((suite) => suite.module === "renderer").map(({ id }) => id),
    ["renderer-foundations", "renderer-workbench", "renderer-products"],
  );

  for (const [changedFile, directOwner] of [
    ["apps/desktop/src/features/todos/TodoPage.tsx", "renderer-products"],
    ["apps/desktop/src/presentation/customer-error.ts", "renderer-foundations"],
  ]) {
    const directPlan = selectSuites(catalog, { profile: "affected", changedFiles: [changedFile] });
    assert.ok(
      directPlan.suites.find(({ id }) => id === directOwner).reasons.includes(
        `source-scope:${changedFile}`,
      ),
      `${changedFile} is directly owned by ${directOwner}`,
    );
  }

  for (const [testPath, directOwner] of [
    ["apps/desktop/src/features/todos/TodoPage.test.tsx", "renderer-products"],
    ["apps/desktop/src/presentation/customer-error.test.ts", "renderer-foundations"],
  ]) {
    assert.deepEqual(
      selectSuites(catalog, { profile: "quick", testPaths: [testPath] })
        .suites.map(({ id }) => id),
      [directOwner],
    );
  }
});

test("Core pure and loopback tests have exact machine owners", () => {
  for (const [testPath, expectedSuite] of [
    ["crates/core-service/tests/meeting_storage_escape.rs", "rust-core-service"],
    [
      "crates/core-service/tests/wechat_subscription_poller.rs",
      "rust-core-service-loopback-wechat-poller",
    ],
  ]) {
    const plan = selectSuites(catalog, { profile: "quick", testPaths: [testPath] });
    assert.deepEqual(plan.suites.map(({ id }) => id), [expectedSuite]);
  }

  const wechatPoller = selectSuites(catalog, {
    profile: "quick",
    testPaths: ["crates/core-service/tests/wechat_subscription_poller.rs"],
  }).suites[0];
  assert.deepEqual(wechatPoller.command.args.slice(-2), ["--test", "wechat_subscription_poller"]);
  assert.deepEqual(wechatPoller.qualification.capabilities, ["loopback-listener"]);

  for (const [changedFile, expectedSuite] of [
    [
      "crates/core-service/src/selected_channel/wechat/auth.rs",
      "rust-core-service-loopback-wechat-auth",
    ],
    [
      "crates/core-service/src/selected_channel/wechat/subscription_poller.rs",
      "rust-core-service-loopback-wechat-poller",
    ],
  ]) {
    const plan = selectSuites(catalog, { profile: "affected", changedFiles: [changedFile] });
    assert.ok(plan.suites.some(({ id }) => id === expectedSuite), changedFile);
  }

  const selectedChannelProducer = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["crates/selected-channel/src/wechat/service.rs"],
  });
  assert.ok(selectedChannelProducer.suites.some(
    ({ id, reasons }) => id === "rust-core-service-loopback-wechat-poller"
      && reasons.includes("selection-edge:rust-selected-channel"),
  ));
});

test("Office apps and xlsx-sidecar changes select source-complete machine suites", () => {
  for (const [testPath, suiteId, packageName] of [
    ["office/engine/apps/docs/tests/pagination.test.ts", "office-docs", "@genoffice/docs"],
    ["office/engine/apps/sheets/tests/goto.test.ts", "office-sheets", "@genoffice/sheets"],
    ["office/engine/apps/slides/tests/theme.test.ts", "office-slides", "@genoffice/slides"],
  ]) {
    const plan = selectSuites(catalog, { profile: "quick", testPaths: [testPath] });
    assert.deepEqual(plan.suites.map(({ id }) => id), [suiteId]);
    assert.deepEqual(plan.suites[0].command.args.slice(0, 6), [
      "--filter", packageName, "exec", "vitest", "run", "--reporter=json",
    ]);
    assert.equal(plan.suites[0].command.args.at(-1), testPath.split("/").slice(-2).join("/"));
  }

  const sidecar = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["office/engine/apps/sheets/native/xlsx-engine/src/lib.rs"],
  });
  assert.ok(sidecar.suites.some(({ id }) => id === "rust-xlsx-sidecar"));
  assert.ok(sidecar.suites.some(({ id }) => id === "office-sheets"));

  const migration = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["crates/migration-support/src/lib.rs"],
  });
  assert.ok(migration.suites.some(({ id }) => id === "rust-migration-support"));
  assert.equal(migration.requiresSourceCompleteApproval, false);
});

test("affected handbook changes select development tools without loopback or source-complete expansion", () => {
  for (const changedFile of [
    "docs/300-operations/310-testing.md",
    "docs/400-contracts/400-system-boundaries.md",
    "scripts/governance/handbook/handbook-document-graph.mjs",
  ]) {
    const plan = selectSuites(catalog, { profile: "affected", changedFiles: [changedFile] });
    assert.equal(plan.requiresSourceCompleteApproval, false, changedFile);
    assert.deepEqual(plan.suites.map(({ id }) => id), ["development-tools"], changedFile);
  }
});

test("Windows operator sources select their target-qualified suites", () => {
  for (const [changedFile, expectedSuite] of [
    [
      "scripts/release/operator/windows-install-verifier/configure-windows-install-verifier.ps1",
      "windows-install-verifier-task",
    ],
    [
      "scripts/release/operator/windows-install-verifier/windows-install-verifier-worker.mjs",
      "windows-install-verifier-worker",
    ],
    [
      "scripts/release/operator/windows-runner/configure-windows-signing-runner.ps1",
      "windows-signing-runner-task",
    ],
  ]) {
    const plan = selectSuites(catalog, { profile: "affected", changedFiles: [changedFile] });
    assert.ok(plan.suites.some(({ id }) => id === expectedSuite), changedFile);
  }
});

test("development tool partitions have disjoint test ownership", () => {
  const suiteIds = [
    "development-tools",
    "source-performance-validation",
    "windows-install-verifier-task",
    "windows-install-verifier-worker",
    "windows-signing-runner-task",
  ];
  const owners = new Map();
  for (const suiteId of suiteIds) {
    const plan = selectSuites(catalog, { profile: "quick", suiteIds: [suiteId] });
    const files = plan.suites[0].command.args.filter((value) => value.endsWith(".test.mjs"));
    assert.ok(files.length > 0, suiteId);
    for (const file of files) {
      assert.equal(owners.has(file), false, `${file} belongs to ${owners.get(file)} and ${suiteId}`);
      owners.set(file, suiteId);
    }
  }
  const repositoryTests = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { encoding: "utf8" },
  ).split("\0").filter((file) => (
    (file.startsWith("scripts/") || file.startsWith(".github/tests/"))
      && file.endsWith(".test.mjs")
      && existsSync(file)
  )).sort();
  assert.deepEqual([...owners.keys()].sort(), repositoryTests);
  assert.equal(owners.get("scripts/release/local/beta-package.test.mjs"), "development-tools");
});

test("affected rejects an empty change set and escalates unknown boundaries without executing silently", () => {
  assert.throws(() => selectSuites(catalog, { profile: "affected" }), /at least one changed/u);

  const plan = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["unmapped/new-boundary.ts"],
  });
  assert.equal(plan.requiresSourceCompleteApproval, true);
  assert.match(plan.approvalReason, /unmapped\/new-boundary\.ts/u);
  assert.deepEqual(
    plan.suites.map((suite) => suite.id),
    catalog.suites.filter(({ sourceComplete }) => sourceComplete).map((suite) => suite.id),
  );

  const mixed = selectSuites(catalog, {
    profile: "affected",
    changedFiles: ["apps/desktop/src/state/event-contract.ts", "unmapped/new-boundary.ts"],
  });
  assert.equal(mixed.requiresSourceCompleteApproval, true);
  assert.deepEqual(
    mixed.suites.map(({ id }) => id),
    catalog.suites.filter(({ sourceComplete }) => sourceComplete).map(({ id }) => id),
  );
});

test("module is explicit and source-complete always returns an approval-gated catalog-order plan", () => {
  assert.throws(() => selectSuites(catalog, { profile: "module" }), /explicit module/u);
  assert.throws(
    () => selectSuites(catalog, { profile: "module", modules: ["missing"] }),
    /unknown module/u,
  );

  const modulePlan = selectSuites(catalog, { profile: "module", modules: ["renderer"] });
  assert.deepEqual(modulePlan.suites.map((suite) => suite.id), [
    "renderer-foundations", "renderer-workbench", "renderer-products",
  ]);

  const complete = selectSuites(catalog, { profile: "source-complete" });
  assert.equal(complete.requiresSourceCompleteApproval, true);
  assert.match(complete.approvalReason, /explicit approval/u);
  assert.deepEqual(
    complete.suites.map((suite) => suite.id),
    catalog.suites.filter(({ sourceComplete }) => sourceComplete).map((suite) => suite.id),
  );
  assert.ok(!complete.suites.some(({ id }) => id === "rust-runtime-client-real-app-server"));
  assert.deepEqual(
    selectSuites(catalog, { profile: "module", modules: ["rust-runtime-client"] })
      .suites.map(({ id }) => id),
    ["rust-runtime-client"],
  );
  for (const module of new Set(catalog.suites.map((suite) => suite.module))) {
    const required = catalog.suites.filter((suite) => suite.module === module && suite.sourceComplete);
    if (required.length === 0) continue;
    const moduleSuites = selectSuites(catalog, { profile: "module", modules: [module] }).suites;
    assert.deepEqual(moduleSuites.map(({ id }) => id), required.map(({ id }) => id));
    assert.ok(moduleSuites.every((suite) => catalog.suitesById.get(suite.id).sourceComplete));
  }

  const explicitQualification = selectSuites(catalog, {
    profile: "quick",
    suiteIds: ["rust-runtime-client-real-app-server"],
  });
  assert.deepEqual(explicitQualification.suites.map(({ id }) => id), [
    "rust-runtime-client-real-app-server",
  ]);
  assert.deepEqual(explicitQualification.suites[0].qualification.external, [
    "CATALYST_APP_SERVER_BIN",
  ]);
});

test("selection input is deduplicated, stable, and profile-specific", () => {
  const plan = selectSuites(catalog, {
    profile: "quick",
    suiteIds: ["development-tools", "development-tools", "renderer-foundations"],
  });
  assert.deepEqual(plan.selection.suiteIds, ["development-tools", "renderer-foundations"]);
  assert.deepEqual(plan.suites.map((suite) => suite.id), ["renderer-foundations", "development-tools"]);
  assert.throws(
    () => selectSuites(catalog, { profile: "affected", changedFiles: ["package.json"], modules: ["renderer"] }),
    /does not accept modules/u,
  );
});

test("Node suite patterns fail closed while explicit quick paths stay narrow", () => {
  const electronPath = "apps/desktop/electron/preload-contract.test.mjs";
  const quick = selectSuites(catalog, {
    profile: "quick",
    suiteIds: ["electron-contracts"],
    testPaths: [electronPath],
  });
  assert.deepEqual(quick.suites[0].command.args, [
    "--test",
    "--test-reporter=tap",
    "--test-concurrency=1",
    "electron/preload-contract.test.mjs",
  ]);

  const brokenSuite = {
    ...catalog.suitesById.get("electron-contracts"),
    entry: {
      ...catalog.suitesById.get("electron-contracts").entry,
      testPatterns: ["electron/no-such-tests-*.test.mjs"],
    },
  };
  const brokenCatalog = {
    ...catalog,
    suites: catalog.suites.map((suite) => suite.id === brokenSuite.id ? brokenSuite : suite),
    suitesById: new Map(catalog.suitesById).set(brokenSuite.id, brokenSuite),
  };
  assert.throws(
    () => selectSuites(brokenCatalog, { profile: "quick", suiteIds: ["electron-contracts"] }),
    /test pattern matched no files/u,
  );
});

test("exclude patterns fail closed and Cargo patterns become target flags before libtest args", () => {
  const electron = catalog.suitesById.get("electron-contracts");
  for (const entry of [
    { ...electron.entry, excludeTestPatterns: ["electron/no-such-test.test.mjs"] },
    { ...electron.entry, testPatterns: ["electron/preload-contract.test.mjs"], excludeTestPatterns: ["electron/app-icon.test.mjs"] },
    { ...electron.entry, testPatterns: ["electron/preload-contract.test.mjs"], excludeTestPatterns: ["electron/preload-contract.test.mjs"] },
  ]) {
    const suite = { ...electron, entry };
    const changed = {
      ...catalog,
      suites: catalog.suites.map((item) => item.id === suite.id ? suite : item),
      suitesById: new Map(catalog.suitesById).set(suite.id, suite),
    };
    assert.throws(() => selectSuites(changed, { profile: "quick", suiteIds: [suite.id] }),
      /exclude test pattern matched no files|outside its includes|selected zero files/u);
  }

  const core = selectSuites(catalog, { profile: "quick", suiteIds: ["rust-core-service"] })
    .suites[0].command.args;
  const separator = core.indexOf("--");
  assert.ok(core.includes("--test"));
  assert.ok(core.lastIndexOf("--test") < separator);
  assert.ok(core.slice(separator).includes("--skip"));

  const exact = selectSuites(catalog, {
    profile: "quick",
    testPaths: ["crates/core-service/tests/automation_scheduler.rs"],
  });
  assert.deepEqual(exact.suites.map(({ id }) => id), ["rust-core-service"]);
  assert.deepEqual(exact.suites[0].command.args.slice(-2), ["--skip", "core_port_serves_a_real_profile_to_the_wechat_tab"]);
  assert.ok(exact.suites[0].command.args.indexOf("automation_scheduler") < exact.suites[0].command.args.indexOf("--"));

  const localApi = selectSuites(catalog, { profile: "quick", suiteIds: ["rust-local-api"] })
    .suites[0].command.args;
  assert.ok(localApi.includes("--lib"));
  assert.ok(localApi.includes("--test"));
  assert.ok(!localApi.includes("server"));

  const localApiServer = selectSuites(catalog, {
    profile: "quick",
    testPaths: ["crates/local-api/tests/server.rs"],
  });
  assert.deepEqual(localApiServer.suites.map(({ id }) => id), ["rust-local-api-loopback"]);
  assert.deepEqual(localApiServer.suites[0].command.args.slice(-2), ["--test", "server"]);
  assert.deepEqual(localApiServer.suites[0].qualification.capabilities, ["loopback-listener"]);
});
