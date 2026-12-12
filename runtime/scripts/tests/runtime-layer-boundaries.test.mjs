import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let graph;

function resolvedGraph() {
  if (graph) return graph;
  const metadata = JSON.parse(execFileSync("cargo", [
    "metadata", "--offline", "--locked", "--format-version", "1",
  ], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }));
  assert.ok(metadata.resolve, "Cargo must provide the resolved dependency graph");
  graph = {
    packages: new Map(metadata.packages.map((pkg) => [pkg.id, pkg])),
    nodes: new Map(metadata.resolve.nodes.map((node) => [node.id, node])),
    members: metadata.workspace_members,
  };
  return graph;
}

function workspacePackage(name) {
  const { packages, members } = resolvedGraph();
  const matches = members.filter((id) => packages.get(id)?.name === name);
  assert.equal(matches.length, 1, `expected one workspace package named ${name}`);
  return matches[0];
}

function dependencyPath(from, targetNames, includeEdge) {
  const { packages, nodes } = resolvedGraph();
  const queue = [[workspacePackage(from)]];
  const seen = new Set(queue[0]);
  for (let index = 0; index < queue.length; index += 1) {
    const path = queue[index];
    const id = path.at(-1);
    const pkg = packages.get(id);
    assert.ok(pkg, `missing resolved package ${id}`);
    if (targetNames.has(pkg.name)) {
      return path.map((step) => packages.get(step).name);
    }
    const node = nodes.get(id);
    assert.ok(node, `missing resolved dependency node for ${pkg.name}`);
    for (const dependency of node.deps) {
      if (!includeEdge(dependency) || seen.has(dependency.pkg)) continue;
      seen.add(dependency.pkg);
      queue.push([...path, dependency.pkg]);
    }
  }
  return null;
}

// Cargo metadata resolves the workspace's default feature selection with feature
// unification. Follow only resolved edges, not optional manifest declarations.
// Normal edges check the runtime layer; the stronger second scope also protects
// test/build dependencies from reintroducing a TUI dependency. Target-specific
// edges are included: this is a dependency guard, not a platform build verdict.
// Neither scope claims coverage of every possible non-default feature selection.
const scopes = [
  ["normal dependencies", (edge) => edge.dep_kinds.some(({ kind }) => kind === null)],
  ["normal, dev and build dependencies", () => true],
];
const headlessPackages = [
  "catalyst-runtime",
  "catalyst-app-server",
  "catalyst-provider-core",
  "catalyst-credentials",
  "catalyst-providers",
  "catalyst-anthropic-adapter",
  "catalyst-tool-search",
  "catalyst-tool-browser",
  "catalyst-tool-image-gen",
  "catalyst-tool-market-data",
  "catalyst-document-runtime",
  "catalyst-private-skills",
  "catalyst-desktop-core",
  "catalyst-migration",
  "catalyst-package-catalog",
  "catalyst-auth-client",
  "catalyst-auth-protocol",
  "catalyst-app-server-protocol",
];

for (const [scope, includeEdge] of scopes) {
  for (const name of headlessPackages) {
    test(`${name} stays independent of TUI through ${scope}`, () => {
      const path = dependencyPath(name, new Set(["codex-tui", "catalyst-codex"]), includeEdge);
      assert.equal(path, null, `TUI dependency violates the layer boundary: ${path?.join(" -> ")}`);
    });
  }
}

test("the TUI entry point consumes the shared Runtime through normal dependencies", () => {
  const path = dependencyPath(
    "catalyst-codex",
    new Set(["catalyst-runtime"]),
    scopes[0][1],
  );
  assert.ok(path, "catalyst-codex must depend on catalyst-runtime");
});
