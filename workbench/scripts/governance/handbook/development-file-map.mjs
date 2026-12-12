import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FILE_MAP_BEGIN = "<!-- CATALYST-FILE-MAP:BEGIN -->";
export const FILE_MAP_END = "<!-- CATALYST-FILE-MAP:END -->";

const FILE_MAP_PREAMBLE = `# 技术责任清单

本文件是按稳定路径组生成的技术 path-location inventory，用于定位子系统、消费者和最小验证入口；表中描述
只说明路径用途，不赋予规范权威。它不是人员 \`CODEOWNERS\`，跨层产品域导航以[系统 ownership 与边界契约](../400-contracts/400-system-boundaries.md)为准。
本文件由 \`pnpm handbook:generate\` 生成，请修改 \`scripts/governance/handbook/development-file-map.mjs\` 的分类器而非生成结果。`;

const REPOSITORIES = [{ name: "Workbench", directory: "." }];

const LOCAL_CONFIGURATION_PREFIXES = [".codex/", ".qoder/"];

const RENDERER_FEATURE_SUBSYSTEMS = new Map([
  ["account", "Account access"],
  ["automations", "Automations"],
  ["composer", "Composer UI"],
  ["conversation", "Conversation UI"],
  ["files", "File context"],
  ["integrations", "Integrations"],
  ["meeting", "Meeting"],
  ["ppt-pro", "PPT Pro"],
  ["research-repository", "Research Repository"],
  ["selected-channel", "Selected Channel"],
  ["settings", "Settings and credentials"],
  ["shell", "Desktop shell"],
  ["transfer-station", "Transfer Station"],
  ["workspace", "Workspace navigation"],
]);

const RUST_CRATES = new Map([
  ["automation", ["Automations", "catalyst-automation"]],
  ["broker-reports", ["Research Repository", "catalyst-broker-reports"]],
  ["catalyst-doctor-engine", ["Desktop diagnostics", "catalyst-doctor-engine"]],
  [
    "codex-runtime-client",
    ["Codex Runtime adapter", "catalyst-codex-runtime-client"],
  ],
  ["core-service", ["Workbench Local Backend", "catalyst-core-service"]],
  ["local-api", ["Local API", "catalyst-local-api"]],
  ["meeting", ["Meeting", "catalyst-meeting"]],
  ["migration-support", ["Customer data migration", "migration-support"]],
  ["ppt-pro", ["PPT Pro", "catalyst-ppt-pro"]],
  ["projections", ["State projections", "catalyst-projections"]],
  ["protocol", ["Protocol contracts", "catalyst-protocol"]],
  [
    "release-runtime",
    ["Runtime release integration", "catalyst-release-runtime"],
  ],
  ["selected-channel", ["Selected Channel", "catalyst-selected-channel"]],
]);

const DOCUMENT_OWNERSHIP = new Map([
  [
    "DEVELOPMENT.md",
    [
      "Development navigation",
      "Owns environment setup, high-frequency local commands, and routes to detailed development, testing, Runtime, packaging, and release guides.",
      "Developers and agents entering local development",
      "Direct documentation and testing-entrypoint tests",
    ],
  ],
  [
    "scripts/README.md",
    [
      "Development tooling navigation",
      "Routes repository automation to development, project-test, release, and direct-test owners.",
      "Developers, agents, CI, and release engineering",
      "Direct documentation and generated-map tests",
    ],
  ],
  [
    "runtime/README.md",
    [
      "Runtime metadata navigation",
      "Explains Runtime, Skill, protocol, component lock, and provenance ownership and update boundaries.",
      "Runtime integrators, release engineering, developers, and agents",
      "Direct lock and documentation contract tests",
    ],
  ],
  [
    "packaging/README.md",
    [
      "Packaging input navigation",
      "Explains repository-owned packaging inputs and the Document Runtime lock boundary.",
      "Desktop packaging, development tooling, and release engineering",
      "Direct development-lock and Document Runtime tests",
    ],
  ],
  [
    "docs/README.md",
    [
      "Documentation onboarding",
      "Provides the canonical handbook index and human reading paths.",
      "New developers, reviewers, and operators",
      "Direct documentation contract tests",
    ],
  ],
  [
    "docs/100-foundations/100-system-overview.md",
    [
      "System foundations",
      "Explains the human system model, process roles, call direction, and common misunderstandings.",
      "People learning the Workbench architecture",
      "Handbook governance and link tests",
    ],
  ],
  [
    "docs/100-foundations/110-request-flow.md",
    [
      "Request-flow foundations",
      "Explains representative business and host-capability requests across trust boundaries.",
      "People learning cross-process request flow",
      "Handbook governance and link tests",
    ],
  ],
  [
    "docs/200-concepts/210-renderer.md",
    [
      "Renderer concepts",
      "Explains stable Renderer concepts and routes readers to authoritative state and event contracts.",
      "Developers entering Renderer work",
      "Handbook governance and direct Renderer state tests",
    ],
  ],
  [
    "docs/200-concepts/215-preload.md",
    [
      "preload concepts",
      "Explains the preload role, capability shape, and non-goals for human orientation.",
      "Developers crossing the Renderer and Electron Main boundary",
      "Handbook governance and preload contract tests",
    ],
  ],
  [
    "docs/200-concepts/220-electron-main.md",
    [
      "Electron Main concepts",
      "Explains stable Electron Main host and lifecycle concepts for human orientation.",
      "Developers entering desktop host work",
      "Handbook governance and direct migration tests",
    ],
  ],
  [
    "docs/200-concepts/230-local-backend.md",
    [
      "Local Backend concepts",
      "Explains stable Local Backend authority, scope, durability, recovery, and storage concepts.",
      "Developers entering Local Backend work",
      "Handbook governance and direct authority tests",
    ],
  ],
  [
    "docs/200-concepts/240-agent-runtime.md",
    [
      "Agent Runtime concepts",
      "Explains the Agent Runtime role and stable conversation execution concepts.",
      "Developers entering Runtime integration work",
      "Handbook governance and direct protocol tests",
    ],
  ],
  [
    "docs/200-concepts/250-resource-catalog.md",
    [
      "Local API resource concepts",
      "Explains Resource and Event concepts and routes readers to their authoritative domain contracts.",
      "Local API, Renderer consumers, and product-domain reviewers",
      "Handbook governance and direct Local API contract tests",
    ],
  ],
  [
    "docs/200-concepts/260-trust-and-naming.md",
    [
      "Trust and naming concepts",
      "Explains stable trust-layer, capability, and naming concepts for human orientation.",
      "Developers and reviewers entering trust-sensitive work",
      "Handbook governance and direct authority tests",
    ],
  ],
  [
    "docs/200-concepts/270-state-sync.md",
    [
      "State sync and invalidation",
      "Explains cross-component projection and invalidation concepts for human orientation.",
      "Developers reasoning about state across components",
      "Handbook governance and direct event and fold tests",
    ],
  ],
  [
    "docs/300-operations/300-development.md",
    [
      "Development operations",
      "Owns local development, mock account, source overrides, FunASR, and Renderer development operations.",
      "Developers operating local Workbench",
      "Direct development tooling tests",
    ],
  ],
  [
    "docs/300-operations/310-testing.md",
    [
      "Test governance",
      "Owns T1-T4 selection, L0-L6 evidence, T2 machine governance, and result semantics.",
      "Developers, agents, CI, and release qualification",
      "Direct testing-entrypoint and project-test tests",
    ],
  ],
  [
    "docs/300-operations/315-daily-maintenance.md",
    [
      "Daily maintenance navigation",
      "Routes nine maintenance concerns to their existing cross-repository contract owners and minimum evidence.",
      "Developers maintaining data compatibility and recovery",
      "Handbook governance and document graph checks",
    ],
  ],
  [
    "docs/300-operations/320-test-commands.md",
    [
      "Test command operations",
      "Owns exact test commands, cwd, argv expansion, zero-match, and loopback traps.",
      "Developers and test automation",
      "Direct testing-entrypoint tests",
    ],
  ],
  [
    "docs/300-operations/330-macos-validation.md",
    [
      "macOS validation",
      "Owns development L4 and packaged L5 CDP validation lifecycle and evidence boundaries.",
      "Qualified macOS operators",
      "Direct validation contract tests",
    ],
  ],
  [
    "docs/300-operations/340-packaging.md",
    [
      "Desktop packaging",
      "Owns packaging order, signing and notarization boundaries, and artifact inspection.",
      "Release engineering and qualified platform operators",
      "Direct packaging contracts",
    ],
  ],
  [
    "docs/300-operations/350-desktop-release.md",
    [
      "Desktop release and recovery",
      "Owns normal release, safe resume, runner boundaries, promotion, and prohibited operations.",
      "Release engineering and incident recovery",
      "Direct release and recovery tests",
    ],
  ],
  [
    "docs/300-operations/360-runtime-components.md",
    [
      "Runtime component operations",
      "Owns external component publication, immutable storage, canary, cache, cleanup, and recovery.",
      "Runtime component publishers and release engineering",
      "Direct component and release tests",
    ],
  ],
  [
    "docs/400-contracts/400-system-boundaries.md",
    [
      "System ownership and boundaries",
      "Owns normative process ownership, API boundaries, compatibility identifiers, and non-GUI entries.",
      "All process boundaries and integrators",
      "Direct boundary and naming tests",
    ],
  ],
  [
    "docs/400-contracts/410-account-and-data-scope.md",
    [
      "Product Account authority",
      "Owns Product Account states, epoch, scope, owner registry, guards, QCC, and Runtime handoff boundaries.",
      "All Account and Project domains",
      "Direct authority and owner tests",
    ],
  ],
  [
    "docs/400-contracts/420-durable-mutations.md",
    [
      "Durable mutation and recovery",
      "Owns Project/Task and Automation durable proof, replay, delivery, migration, and acceptance.",
      "Local API, Local Backend domains, and Renderer projection",
      "Direct receipt and recovery tests",
    ],
  ],
  [
    "docs/400-contracts/430-customer-data-and-upgrades.md",
    [
      "Customer data and upgrades",
      "Owns customer data locations, recovery units, migration, relocation, privacy, and upgrade acceptance.",
      "Migration, persistence, support, and release qualification",
      "Direct migration and recovery tests",
    ],
  ],
  [
    "docs/400-contracts/440-chat-events.md",
    [
      "Chat event contract",
      "Owns Runtime notification forwarding, Renderer fold, seed-only snapshots, resync, and terminal semantics.",
      "Runtime adapter, Local Backend event bridge, and Renderer state",
      "Direct event and fold tests",
    ],
  ],
  [
    "docs/400-contracts/450-observability.md",
    [
      "Observability contract",
      "Owns diagnostic identity, schema, loss, privacy, retention, and export behavior.",
      "Renderer, Electron Main, Local Backend, adapter, and support",
      "Direct observability and error tests",
    ],
  ],
  [
    "docs/400-contracts/460-model-usage.md",
    [
      "Model usage contract",
      "Owns usage schemas, idempotency, outbox, upload, privacy, and rollout boundaries.",
      "Runtime adapter, usage pipeline, and reporting consumers",
      "Direct usage contract tests",
    ],
  ],
  [
    "docs/400-contracts/470-desktop-update.md",
    [
      "Desktop update contract",
      "Owns update authority, readiness, install transaction, recovery, and platform qualification.",
      "Renderer settings, Electron updater, Local Backend readiness, and release operations",
      "Direct updater and installer tests",
    ],
  ],
  [
    "docs/400-contracts/480-versioning-and-compatibility.md",
    [
      "Version and compatibility contract",
      "Owns independent API, schema, namespace, storage, and identity version axes plus upgrade and retirement gates.",
      "Cross-process integrators, persistence owners, and release engineering",
      "Handbook governance and direct producer-consumer compatibility tests",
    ],
  ],
]);

const GROUP_PATTERNS = [
  {
    match: (p) => p.startsWith("scripts/project-tests/"),
    path: "scripts/project-tests/**",
    subsystem: "Project source test infrastructure",
    responsibility:
      "Catalogs, conservatively selects, shards, executes, and normalizes project-source test evidence.",
    consumers: "Developers and project-source test automation",
    verification: "Direct project-test infrastructure node:test files",
  },
  {
    match: (p) =>
      /(^|\/)(tests?|__tests__)(\/|$)|\.(tests?|spec)\.[^.]+$/.test(p),
    path: "tests and test modules",
    subsystem: "Verification",
    responsibility:
      "Executable unit, integration, contract, and end-to-end verification.",
    consumers: "Developers and CI",
    verification: "Repository test commands",
  },
  {
    match: (p) => /(^|\/)(fixtures?|snapshots?)(\/|$)/.test(p),
    path: "fixtures/**",
    subsystem: "Verification fixtures",
    responsibility:
      "Stable inputs and expected outputs used by automated verification.",
    consumers: "Test suites",
    verification: "Repository test commands",
  },
  {
    match: (p) =>
      /(^|\/)(gen|generated|schemas?)(\/|$)|\.schema\.json$/.test(p),
    path: "generated and schema artifacts",
    subsystem: "Generated contracts",
    responsibility:
      "Generated protocol, schema, and binding artifacts; regenerate instead of hand editing.",
    consumers: "Protocol clients and build tooling",
    verification: "Protocol generation and drift checks",
  },
  {
    match: (p) => /(^|\/)(icons?|assets?)(\/|$)/.test(p),
    path: "assets and icons",
    subsystem: "Product assets",
    responsibility:
      "Static product imagery, fonts, and platform icon resources.",
    consumers: "Desktop build and renderer",
    verification: "Frontend production build",
  },
  // Historical ledgers retain their tool-facing paths. Listing every dated plan/spec/report
  // individually added hundreds of rows whose generated responsibility text carried no information.
  {
    match: (p) => p.startsWith("docs/500-archive/"),
    path: "docs/500-archive/**",
    subsystem: "Historical archive",
    responsibility:
      "Curated summaries of superseded work and snapshot-bound verification ledgers kept only as historical evidence.",
    consumers: "Developers and agents tracing past decisions",
    verification: "Not executable; no gate",
  },
  {
    match: (p) => p.startsWith("docs/superpowers/"),
    path: "docs/superpowers/**",
    subsystem: "Historical archive",
    responsibility:
      "Dated one-off SDD plans and designs retained at their Skills default path.",
    consumers: "Developers and agents tracing past decisions",
    verification: "Not executable; no gate",
  },
  {
    match: (p) => p.startsWith("office/engine/docs/superpowers/"),
    path: "office/engine/docs/superpowers/**",
    subsystem: "Historical archive",
    responsibility:
      "Dated Office engine plans and designs retained at their Skills default path.",
    consumers: "Developers and agents tracing past decisions",
    verification: "Not executable; no gate",
  },
  {
    match: (p) => p.startsWith(".superpowers/"),
    path: ".superpowers/**",
    subsystem: "Historical archive",
    responsibility:
      "Dated task reports and progress ledgers retained at their Skills default path.",
    consumers: "Developers and agents tracing past decisions",
    verification: "Not executable; no gate",
  },
  {
    match: (p) => p.startsWith("docs/workstreams/"),
    path: "docs/workstreams/**",
    subsystem: "Historical archive",
    responsibility:
      "PPT Pro workstream ledgers retained at their Skills default path.",
    consumers: "Developers and agents tracing past decisions",
    verification: "Not executable; no gate",
  },
];

function stableOwnershipGroup(file) {
  const documentOwnership = DOCUMENT_OWNERSHIP.get(file);
  if (documentOwnership) {
    const [subsystem, responsibility, consumers, verification] =
      documentOwnership;
    return { path: file, subsystem, responsibility, consumers, verification };
  }

  if (
    file
    === "scripts/release/operator/windows-install-verifier/windows-install-verifier-trust.json"
  ) {
    return {
      path: file,
      subsystem: "Windows install verification",
      responsibility:
        "Pins the public trust root accepted by the elevated Windows installer verifier.",
      consumers: "Windows release request and verifier configuration tooling",
      verification: "Direct windows-install-ticket node:test contract",
    };
  }

  if (file === "scripts/protocol/protocol-hash.tests.ps1") {
    return {
      path: file,
      subsystem: "Protocol verification",
      responsibility:
        "Verifies deterministic protocol hashing for canonical JSON and ordinary files.",
      consumers: "Windows CI and protocol maintainers",
      verification: "Windows CI PowerShell check",
    };
  }

  if (
    file === "scripts/governance/source-policy/check-source-policy.tests.ps1"
  ) {
    return {
      path: file,
      subsystem: "Source policy verification",
      responsibility:
        "Executes the PowerShell contract tests for repository source policy.",
      consumers: "Windows CI and repository governance",
      verification: "Windows CI PowerShell check",
    };
  }

  if (file.startsWith("scripts/diagnostics/")) {
    return {
      path: "scripts/diagnostics/**",
      subsystem: "Diagnostics tooling",
      responsibility:
        "Owns diagnostics registry governance, Analyzer CLI, and controlled local verification.",
      consumers:
        "Electron diagnostics, support tooling, and repository governance",
      verification:
        "Analyzer tests are colocated; registry evolution uses the frozen scripts/tests/diagnostics-registry.test.mjs path",
    };
  }

  for (const [files, ownership] of [
    [
      [
        "scripts/dev-with-source-skills.mjs",
        "scripts/macos-dev.sh",
        "scripts/mock-product-account-control.mjs",
      ],
      [
        "scripts development entry facades",
        "Development entrypoints",
        "Keeps stable developer commands while implementation helpers remain under scripts/development/.",
      ],
    ],
    [
      [
        "scripts/funasr-release.mjs",
        "scripts/runtime-release-lock.mjs",
        "scripts/update-release-locks.mjs",
      ],
      [
        "scripts Runtime release contracts",
        "Runtime release contracts",
        "Owns cross-lifecycle Runtime, Skill, and FunASR release identity contracts and lock updates.",
      ],
    ],
    [
      [
        "scripts/prepare-electron-vendor.mjs",
        "scripts/verify-packaged-catalyst.mjs",
      ],
      [
        "scripts packaging composition roots",
        "Packaging composition",
        "Owns stable vendor preparation and packaged Catalyst verification entrypoints across profiles.",
      ],
    ],
    [
      ["scripts/run-without-release-credentials.mjs"],
      [
        "scripts credential isolation facade",
        "Credential isolation",
        "Removes release credentials from development and packaging subprocess boundaries.",
      ],
    ],
  ]) {
    if (files.includes(file)) {
      const [groupPath, subsystem, responsibility] = ownership;
      return {
        path: groupPath,
        subsystem,
        responsibility,
        consumers: "Development, packaging, and release composition roots",
        verification: "Direct owner tests through pnpm test:development-tools",
      };
    }
  }

  for (const [prefix, ownership] of [
    [
      "scripts/release/desktop/",
      [
        "scripts/release/desktop/**",
        "Desktop release build",
        "Builds and validates platform desktop artifacts before publication.",
      ],
    ],
    [
      "scripts/release/github/",
      [
        "scripts/release/github/**",
        "GitHub desktop release",
        "Owns immutable GitHub release inventory, upload, reconciliation, and finalization.",
      ],
    ],
    [
      "scripts/release/faynosync/",
      [
        "scripts/release/faynosync/**",
        "FaynoSync publication",
        "Stages, verifies, and publishes the desktop updater asset matrix.",
      ],
    ],
    [
      "scripts/release/operator/",
      [
        "scripts/release/operator/**",
        "Release operator tooling",
        "Owns explicitly invoked runner, credential, and installation-verification maintenance tools.",
      ],
    ],
    [
      "scripts/development/",
      [
        "scripts/development/**",
        "Development automation",
        "Owns local launch helpers, dependency checks, development vendor preparation, and mock controls.",
      ],
    ],
    [
      "scripts/governance/",
      [
        "scripts/governance/**",
        "Repository governance",
        "Owns handbook generation, source policy, and structured error-surface enforcement.",
      ],
    ],
    [
      "scripts/testing/",
      [
        "scripts/testing/**",
        "Acceptance orchestration",
        "Composes bounded repository acceptance checks without claiming target-platform delivery qualification.",
      ],
    ],
    [
      "scripts/shared/async/",
      [
        "scripts/shared/async/**",
        "Shared async tooling",
        "Provides bounded asynchronous primitives shared across repository automation owners.",
      ],
    ],
  ]) {
    if (file.startsWith(prefix)) {
      const [groupPath, subsystem, responsibility] = ownership;
      return {
        path: groupPath,
        subsystem,
        responsibility,
        consumers: "Packaging, release, and development tooling",
        verification: "Direct colocated node:test contracts",
      };
    }
  }

  if (
    file.startsWith("scripts/release/")
    && path.posix.dirname(file) === "scripts/release"
  ) {
    return {
      path: "scripts/release/*",
      subsystem: "Runtime component and release coordination",
      responsibility:
        "Owns stable release gates and the current Desktop Runtime component publication chain.",
      consumers:
        "Release workflows, packaging composition roots, and release operators",
      verification:
        "Direct colocated node:test contracts; target-platform qualification remains separate",
    };
  }

  if (file.startsWith("apps/windows-doctor/")) {
    return {
      path: "apps/windows-doctor/**",
      subsystem: "Windows launch and process supervision",
      responsibility:
        "Owns the Windows launcher, startup failure presentation, and authenticated Job Object process supervisor.",
      consumers:
        "Electron Main, Agent Runtime adapter, support tooling, and Windows users",
      verification:
        "cargo test --locked -p catalyst-windows-doctor; Windows-only qualification remains separate",
    };
  }

  if (file.startsWith("office/engine/apps/sheets/native/xlsx-engine/")) {
    return {
      path: "office/engine/apps/sheets/native/xlsx-engine/**",
      subsystem: "Office Sheets",
      responsibility:
        "Owns the native xlsx-sidecar parser, recalculation, archive, and spreadsheet persistence boundary.",
      consumers: "Office Sheets and spreadsheet document tooling",
      verification:
        "cargo test --locked -p xlsx-sidecar, then reviewed T2 rust-xlsx-sidecar plan",
    };
  }

  const feature = file.match(/^apps\/desktop\/src\/features\/([^/]+)\//u)?.[1];
  const featureSubsystem = RENDERER_FEATURE_SUBSYSTEMS.get(feature);
  if (featureSubsystem) {
    return {
      path: `apps/desktop/src/features/${feature}/**`,
      subsystem: featureSubsystem,
      responsibility: `Owns the ${featureSubsystem} Renderer feature, bindings, presentation, and colocated tests.`,
      consumers: "Desktop renderer and end users",
      verification:
        "Direct colocated Vitest, then reviewed T2 affected/module plan",
    };
  }

  const crate = file.match(/^crates\/([^/]+)\//u)?.[1];
  const crateOwnership = RUST_CRATES.get(crate);
  if (crateOwnership) {
    const [subsystem, packageName] = crateOwnership;
    return {
      path: `crates/${crate}/**`,
      subsystem,
      responsibility: `Owns the ${subsystem} Rust crate, public crate boundary, persistence, and crate tests.`,
      consumers: "Local Backend and dependent Rust crates",
      verification: `cargo test --locked -p ${packageName}, then reviewed T2 module plan`,
    };
  }

  if (file.startsWith("apps/desktop/electron/migration/")) {
    return {
      path: "apps/desktop/electron/migration/**",
      subsystem: "Customer data migration",
      responsibility:
        "Owns legacy-data detection, snapshotting, reconciliation, path rebasing, and reclaim policy.",
      consumers: "Electron Main, upgrade recovery, and customer data workflows",
      verification:
        "Direct migration node:test files, then reviewed T2 electron plan",
    };
  }

  if (file.startsWith("apps/desktop/electron/process-ownership/")) {
    return {
      path: "apps/desktop/electron/process-ownership/**",
      subsystem: "Desktop process ownership",
      responsibility:
        "Owns Electron child-process lifecycle orchestration and platform-specific terminal proof.",
      consumers: "Electron Main host resource owners",
      verification:
        "Direct process-ownership node:test files, then reviewed T2 electron plan",
    };
  }

  return undefined;
}

function gitFiles(repositoryRoot, args) {
  return execFileSync("git", ["-C", repositoryRoot, ...args], {
    encoding: "utf8",
    windowsHide: true,
  })
    .split("\0")
    .filter(Boolean);
}

function humanize(value) {
  return value
    .replace(/\.[^.]+$/, "")
    .replace(/[-_.]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
}

function subsystemFor(file) {
  const directoryRules = [
    ["apps/desktop/electron/main.mjs", "Electron Main"],
    ["apps/desktop/electron/preload.cjs", "Electron preload bridge"],
    ["apps/desktop/electron/observability-", "Electron observability"],
    ["apps/desktop/src/app/ConnectedApp.tsx", "Renderer composition"],
    [
      "apps/desktop/src/platform/desktop-bootstrap.ts",
      "Renderer host adapters",
    ],
    [
      "apps/desktop/src/state/commands/EventSyncCoordinator.ts",
      "Renderer event synchronization",
    ],
    ["apps/desktop/src/state/event-contract.ts", "Renderer event contract"],
    ["apps/desktop/src/state/event-reducer.ts", "Renderer event projection"],
    ["electron/process-ownership", "Desktop process ownership"],
    ["features/composer", "Composer UI"],
    ["features/model-selection", "Model selection"],
    ["features/thread-launch", "Thread launch"],
    ["features/conversation", "Conversation UI"],
    ["features/workspace", "Workspace navigation"],
    ["features/files", "File context"],
    ["features/automations", "Automations"],
    ["features/integrations", "Integrations"],
    ["features/settings", "Settings and credentials"],
    ["features/account", "Account access"],
    ["features/status", "Runtime status"],
    ["features/shell", "Desktop shell"],
    ["src-tauri", "Tauri desktop host"],
    ["codex-runtime", "Codex Runtime adapter"],
    ["agent-runtime", "Agent Runtime integration"],
    ["local-backend", "Local Backend integration"],
    ["private-skills", "Private skills"],
    ["auth", "Authentication"],
    ["document-runtime", "Document runtime"],
    ["automation", "Automations"],
    ["protocol", "Protocol contracts"],
    ["local-api", "Local API"],
    ["core-service", "Workbench Local Backend"],
    ["projections", "State projections"],
    ["provider", "Provider management"],
    ["context", "Context management"],
    ["updates", "Desktop updates"],
    ["packaging", "Release packaging"],
    ["scripts", "Development tooling"],
    ["deploy", "Deployment"],
    ["services", "Runtime services"],
    [".github", "Continuous integration"],
  ];
  return (
    directoryRules.find(([fragment]) => file.includes(fragment))?.[1]
    ?? "Product infrastructure"
  );
}

function responsibilityFor(file) {
  const base = path.posix.basename(file);
  const subject = humanize(base);
  if (/\.tsx$/.test(file))
    return `Implements the ${subject} React view or interaction component.`;
  if (/\.css$/.test(file))
    return `Defines the ${subject} visual layout and styling contract.`;
  if (/routes?\.rs$/.test(file))
    return `Exposes ${subject} request routing and response handling.`;
  if (/\.rs$/.test(file))
    return `Implements the ${subject} Rust runtime responsibility.`;
  if (/\.(ts|mjs|js)$/.test(file))
    return `Implements the ${subject} TypeScript/JavaScript runtime or tooling responsibility.`;
  if (/Cargo\.toml$/.test(file))
    return `Declares the ${humanize(path.posix.dirname(file))} Rust crate dependencies and build metadata.`;
  if (/package(-lock)?\.json$/.test(file))
    return `Declares and locks the ${humanize(path.posix.dirname(file))} Node package graph.`;
  if (/\.(json|toml|ya?ml)$/.test(file))
    return `Configures ${subject} for reproducible development, runtime, or packaging behavior.`;
  if (/\.ps1$|\.sh$/.test(file))
    return `Automates the ${subject} development or release workflow.`;
  if (/\.md$/.test(file))
    return `Maintains the ${subject} operational or technical reference.`;
  return `Defines the ${subject} product resource used by its owning subsystem.`;
}

function consumersFor(subsystem) {
  if (/UI|shell|navigation|view|context/i.test(subsystem))
    return "Desktop renderer and end users";
  if (/protocol|API|transport/i.test(subsystem))
    return "Workbench clients and Catalyst Runtime";
  if (/tooling|integration|packaging|deployment/i.test(subsystem))
    return "Developers, CI, and release engineering";
  return "Owning subsystem and its runtime callers";
}

function verificationFor(file) {
  if (file.startsWith("apps/desktop/electron/")) {
    return "pnpm test:electron && pnpm build";
  }
  if (file.startsWith("apps/")) return "pnpm test && pnpm build";
  if (file.startsWith("crates/")) return "cargo test --workspace --locked";
  if (file.startsWith("scripts/")) return "pnpm test:development-tools";
  if (file.startsWith("services/")) return "Service-local locked tests";
  return "Repository locked build and tests";
}

function groupedEntries(repository, files) {
  const groups = new Map();
  const production = [];
  for (const file of files) {
    let group =
      stableOwnershipGroup(file)
      ?? GROUP_PATTERNS.find(({ match }) => match(file));
    if (
      repository === "Workbench"
      && file.startsWith("apps/desktop/src/")
      && /\.(test|spec)\.[^.]+$/.test(file)
    ) {
      group = {
        path: "apps/desktop/src/**/*.test.*",
        subsystem: "Frontend unit verification",
        responsibility:
          "Component, state, and interaction tests colocated with Workbench frontend production modules.",
        consumers: "Frontend developers and CI",
        verification: "pnpm test",
      };
    }
    if (repository === "Workbench" && file.startsWith("runtime/protocol/")) {
      group = {
        path: "runtime/protocol/**",
        subsystem: "Generated protocol mirror",
        responsibility:
          "Pinned generated Catalyst protocol consumed by the independent Workbench.",
        consumers: "Workbench protocol and local API crates",
        verification: "pnpm check:development-locks and protocol drift checks",
      };
    }
    if (group) {
      const key = `${repository}:${group.path}`;
      groups.set(key, { repository, ...group });
    } else {
      production.push(file);
    }
  }
  return { groups: [...groups.values()], production };
}

function collectOwnedRepository(repository, repositoryRoot, files) {
  const { groups, production } = groupedEntries(repository, files);
  const entries = production.map((file) => {
    const subsystem = subsystemFor(file);
    return {
      repository,
      path: file,
      subsystem,
      responsibility: responsibilityFor(file),
      consumers: consumersFor(subsystem),
      verification: verificationFor(file),
    };
  });
  return [...entries, ...groups];
}

export function collectFileMap(root) {
  const entries = [];
  for (const repository of REPOSITORIES) {
    const repositoryRoot = path.resolve(root, repository.directory);
    if (!fs.existsSync(path.join(repositoryRoot, ".git"))) {
      throw new Error(
        `required repository is missing: ${repository.directory}`,
      );
    }
    // The generated map must be reproducible from a clean checkout and must not capture local,
    // untracked working files. Stage a new repository path before regenerating its inventory row.
    const files = gitFiles(repositoryRoot, ["ls-files", "--cached", "-z"])
      .filter(
        (file) =>
          !LOCAL_CONFIGURATION_PREFIXES.some((prefix) =>
            file.startsWith(prefix),
          ),
      )
      .filter((file) => fs.existsSync(path.join(repositoryRoot, file)));
    entries.push(
      ...collectOwnedRepository(repository.name, repositoryRoot, files),
    );
  }
  return entries.sort((a, b) =>
    `${a.repository}/${a.path}`.localeCompare(
      `${b.repository}/${b.path}`,
      "en",
    ),
  );
}

function escapeCell(value) {
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderFileMap(entries) {
  const lines = [
    FILE_MAP_BEGIN,
    "_This section is generated by `pnpm handbook:generate`; edit the classifier, not this table._",
    "",
    "| Repository | Path or group | Subsystem | Responsibility | Consumers | Verification |",
    "| --- | --- | --- | --- | --- | --- |",
    ...entries.map(
      (entry) =>
        `| ${escapeCell(entry.repository)} | \`${escapeCell(entry.path)}\` | ${escapeCell(entry.subsystem)} | ${escapeCell(entry.responsibility)} | ${escapeCell(entry.consumers)} | ${escapeCell(entry.verification)} |`,
    ),
    FILE_MAP_END,
  ];
  return lines.join("\n");
}

export function checkFileMap(fileMap, entries) {
  const begin = fileMap.indexOf(FILE_MAP_BEGIN);
  const end = fileMap.indexOf(FILE_MAP_END);
  if (begin < 0 || end < 0 || end < begin)
    return ["Generated file responsibility map is missing its marked section."];
  const actual = fileMap
    .slice(begin, end + FILE_MAP_END.length)
    .replaceAll("\r\n", "\n");
  const expected = renderFileMap(entries);
  return actual === expected
    ? []
    : [
        "Generated file responsibility map is stale or different from the tracked repositories.",
      ];
}

function writeFileMap(fileMapPath, entries) {
  const rendered = renderFileMap(entries);
  fs.mkdirSync(path.dirname(fileMapPath), { recursive: true });
  fs.writeFileSync(fileMapPath, `${FILE_MAP_PREAMBLE}\n\n${rendered}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../..",
  );
  const fileMapPath = path.join(
    root,
    "docs/generated/file-responsibility-map.md",
  );
  const entries = collectFileMap(root);
  if (process.argv.includes("--write")) {
    writeFileMap(fileMapPath, entries);
    console.log(
      `Wrote ${entries.length} file responsibility entries to docs/generated/file-responsibility-map.md.`,
    );
  } else {
    const fileMap = fs.existsSync(fileMapPath)
      ? fs.readFileSync(fileMapPath, "utf8")
      : "";
    const errors = checkFileMap(fileMap, entries);
    if (errors.length) {
      for (const error of errors) console.error(error);
      process.exitCode = 1;
    } else {
      console.log(
        `Generated file responsibility map is current (${entries.length} entries).`,
      );
    }
  }
}
