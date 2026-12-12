import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);
const [packageJson, agents, governance, commands, development, cli, consumer, ci] = await Promise.all([
  readFile(new URL("package.json", root), "utf8").then(JSON.parse),
  readFile(new URL("AGENTS.md", root), "utf8"),
  readFile(new URL("docs/300-operations/310-testing.md", root), "utf8"),
  readFile(new URL("docs/300-operations/320-test-commands.md", root), "utf8"),
  readFile(new URL("DEVELOPMENT.md", root), "utf8"),
  readFile(new URL("scripts/project-tests/cli.mjs", root), "utf8"),
  readFile(new URL("scripts/project-tests/consume-ledger.mjs", root), "utf8"),
  readFile(new URL(".github/workflows/ci.yml", root), "utf8"),
]);

const relatedCommand = "pnpm --dir apps/desktop exec vitest related --run --no-passWithNoTests";

test("root test entry points preserve focused and project-source semantics", () => {
  assert.equal(packageJson.scripts["test:related"], relatedCommand);
  assert.equal(packageJson.scripts["test:project-source"], "node scripts/project-tests/cli.mjs");
  assert.equal(
    packageJson.scripts["test:customer-upgrade"],
    "node scripts/testing/acceptance/customer-upgrade-acceptance.mjs",
  );
  assert.equal(
    packageJson.scripts["diagnostics:registry:check"],
    "node scripts/diagnostics/registry/diagnostics-registry.mjs",
  );
  assert.doesNotMatch(packageJson.scripts["test:development-tools"], /\.win32\.test\.mjs/u);
  assert.match(commands, new RegExp(relatedCommand.replaceAll("/", "\\/")));
  assert.match(commands, /pnpm test:customer-upgrade/u);
  assert.match(commands, /pnpm diagnostics:registry:check/u);
  assert.match(commands, /pnpm test:project-source --profile/u);
  for (const source of [governance, commands, development, cli]) {
    assert.doesNotMatch(source, /test:project-source -- --(?:profile|help)/u);
  }
  assert.match(commands, /pnpm test -- <路径>/u);
  assert.match(commands, /Cargo 名称过滤零匹配时可能仍返回成功/u);
});

test("testing governance preserves T1-T4, L0-L6, and T2 machine evidence", () => {
  for (const tier of ["T1", "T2", "T3", "T4"]) assert.ok(governance.includes(tier), tier);
  for (let level = 0; level <= 6; level += 1) assert.ok(governance.includes(`L${level}`), `L${level}`);
  assert.match(governance, /T 与 L 正交/u);
  assert.match(governance, /T3 是 CI 合并责任场景，不保证比 T2 执行更多测试/u);
  for (const term of ["catalog", "plan", "qualification", "ledger", "worktree fingerprint", "零收集", "静默执行"]) {
    assert.ok(governance.includes(term), term);
  }
  for (const status of ["passed", "failed-product", "failed-test", "blocked-environment", "not-qualified", "skipped-approved"]) {
    assert.ok(governance.includes(status), status);
  }
});

test("T2 consumer remains local and current CI uses direct commands", () => {
  assert.match(commands, /consume-ledger\.mjs/u);
  assert.match(consumer, /consumeProjectTestLedger/u);
  assert.doesNotMatch(ci, /consume-ledger\.mjs|test:project-source/u);
  assert.match(ci, /pnpm test:development-tools/u);
  assert.match(ci, /cargo test --workspace/u);
});

test("AGENTS routes only to final document owners and preserves safety boundaries", () => {
  for (const document of [
    "docs/100-foundations/100-system-overview.md",
    "docs/200-concepts/",
    "docs/300-operations/310-testing.md",
    "docs/300-operations/320-test-commands.md",
    "docs/400-contracts/400-system-boundaries.md",
    "docs/400-contracts/410-account-and-data-scope.md",
    "docs/400-contracts/420-durable-mutations.md",
    "docs/400-contracts/430-customer-data-and-upgrades.md",
  ]) assert.ok(agents.includes(document), document);
  assert.doesNotMatch(agents, /docs\/(?:architecture|system|testing|guides|100-architecture|300-guidance|400-reference)\//u);
  for (const concept of ["Renderer", "Electron Main", "Local Backend", "Local API", "Runtime adapter", "Agent Runtime", "Product Account Session", "Desktop Local Capability"]) {
    assert.ok(agents.includes(concept), concept);
  }
  assert.match(agents, /SQLite WAL\/SHM/u);
  assert.match(agents, /本地测试、构建或打包成功不代表已经发布/u);
});

test("DEVELOPMENT remains a compact command entry instead of a second testing handbook", () => {
  assert.ok(development.trimEnd().split("\n").length <= 350);
  assert.match(development, /docs\/300-operations\/310-testing\.md/u);
  assert.match(development, /docs\/300-operations\/320-test-commands\.md/u);
  assert.doesNotMatch(development, /docs\/testing\//u);
});
