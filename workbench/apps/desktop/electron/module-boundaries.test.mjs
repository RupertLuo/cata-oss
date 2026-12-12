import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../package.json", import.meta.url));
const ts = require("typescript");
const root = fileURLToPath(new URL("./", import.meta.url));

async function sources(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) return sources(path);
      return /\.(?:mjs|cjs)$/.test(entry.name) && !entry.name.includes(".test.")
        ? [path]
        : [];
    }),
  );
  return files.flat();
}

async function imports(path) {
  const ast = ts.createSourceFile(
    path,
    await readFile(path, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const dependencies = [];
  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      dependencies.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      dependencies.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return dependencies;
}

test("host modules never import the application composition root", async () => {
  for (const file of await sources(root)) {
    for (const dependency of await imports(file)) {
      if (!dependency.startsWith(".")) continue;
      assert.notEqual(
        resolve(dirname(file), dependency),
        resolve(root, "main.mjs"),
        file,
      );
    }
  }
});

test("model preparation lifecycle receives host effects through its composition", async () => {
  const dependencies = await imports(
    resolve(root, "desktop-model-preparation-lifecycle.mjs"),
  );
  assert.deepEqual(
    dependencies,
    ["./desktop-model-preparation-state.mjs"],
    "The lifecycle owns cancellation and leases; inject filesystem, process and host capabilities.",
  );
});
