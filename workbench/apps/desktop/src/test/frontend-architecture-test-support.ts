import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, posix, relative, resolve, win32 } from "node:path";

import {
  ScriptTarget,
  createSourceFile,
  forEachChild,
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isNewExpression,
  isStringLiteral,
  SyntaxKind,
  type Node,
} from "typescript";

const SOURCE_ROOT = resolve(process.cwd(), "src");

export function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), "utf8");
}

export function featureBridgeSources(): string[] {
  return productionSources()
    .filter((file) => workspacePath(file).startsWith("src/features/"))
    .filter((file) => readFileSync(file, "utf8").includes("window.catalystDesktop"))
    .map(workspacePath)
    .sort();
}

export function importersUnder(sourceDirectory: string, importFragment: string): string[] {
  return productionSources()
    .filter((file) => workspacePath(file).startsWith(sourceDirectory))
    .filter((file) => importedSpecifiers(file).some((specifier) => specifier.includes(importFragment)))
    .map(workspacePath)
    .sort();
}

export function bindingSourcesContaining(fragment: string): string[] {
  return productionSources()
    .filter((file) => workspacePath(file).startsWith("src/features/"))
    .filter((file) => file.endsWith("/binding.ts"))
    .filter((file) => readFileSync(file, "utf8").includes(fragment))
    .map(workspacePath)
    .sort();
}

export function importedSpecifiers(file: string): string[] {
  const contents = readFileSync(file, "utf8");
  const sourceFile = createSourceFile(file, contents, ScriptTarget.Latest);
  const specifiers: string[] = [];

  function visit(node: Node): void {
    if (
      (isImportDeclaration(node) || isExportDeclaration(node))
      && node.moduleSpecifier
      && isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      isCallExpression(node)
      && node.expression.kind === SyntaxKind.ImportKeyword
      && node.arguments.length === 1
      && isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    } else if (
      // `new Worker(new URL("./entry.ts", import.meta.url))` is a real production edge: the
      // bundler emits the entry and its whole graph. Without it the worker chain looks orphaned.
      isNewExpression(node)
      && isIdentifier(node.expression)
      && node.expression.text === "URL"
      && node.arguments?.length
      && isStringLiteral(node.arguments[0])
      && node.arguments[0].text.startsWith(".")
    ) {
      specifiers.push(node.arguments[0].text);
    }
    forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function resolvedSourceImports(file: string): string[] {
  return importedSpecifiers(file).flatMap((specifier) => {
    const resolved = resolveSourceImport(file, specifier);
    return resolved ? [resolved] : [];
  });
}

export type PathApi = Pick<typeof win32, "isAbsolute" | "relative" | "sep">;

export function isPathWithin(
  root: string,
  candidate: string,
  pathApi: PathApi,
): boolean {
  const fromRoot = pathApi.relative(root, candidate);
  return fromRoot.length > 0
    && !pathApi.isAbsolute(fromRoot)
    && fromRoot !== ".."
    && !fromRoot.startsWith(`..${pathApi.sep}`);
}

function resolveSourceImport(importer: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;

  const unresolved = resolve(dirname(importer), specifier);
  const candidates = extname(unresolved)
    ? [unresolved]
    : [
        `${unresolved}.ts`,
        `${unresolved}.tsx`,
        resolve(unresolved, "index.ts"),
        resolve(unresolved, "index.tsx"),
      ];

  return candidates.find((candidate) => (
    isPathWithin(
      SOURCE_ROOT,
      candidate,
      process.platform === "win32" ? win32 : posix,
    )
    && existsSync(candidate)
  )) ?? null;
}

export function featureCycles(): string[][] {
  const graph = new Map<string, Set<string>>();

  for (const file of productionSources()) {
    const feature = featureName(file);
    if (!feature) continue;
    const dependencies = graph.get(feature) ?? new Set<string>();
    graph.set(feature, dependencies);

    for (const importedFile of resolvedSourceImports(file)) {
      const importedFeature = featureName(importedFile);
      if (importedFeature && importedFeature !== feature) {
        dependencies.add(importedFeature);
        if (!graph.has(importedFeature)) graph.set(importedFeature, new Set());
      }
    }
  }

  return stronglyConnectedComponents(graph)
    .filter((component) => component.length > 1)
    .map((component) => component.sort())
    .sort((left, right) => left.join("/").localeCompare(right.join("/")));
}

function featureName(file: string): string | null {
  const match = workspacePath(file).match(/^src\/features\/([^/]+)\//);
  return match?.[1] ?? null;
}

function stronglyConnectedComponents(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  let nextIndex = 0;
  const indexes = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  function visit(node: string): void {
    indexes.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const dependency of graph.get(node) ?? []) {
      if (!indexes.has(dependency)) {
        visit(dependency);
        lowLinks.set(
          node,
          Math.min(lowLinks.get(node)!, lowLinks.get(dependency)!),
        );
      } else if (onStack.has(dependency)) {
        lowLinks.set(
          node,
          Math.min(lowLinks.get(node)!, indexes.get(dependency)!),
        );
      }
    }

    if (lowLinks.get(node) !== indexes.get(node)) return;

    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    components.push(component);
  }

  for (const node of [...graph.keys()].sort()) {
    if (!indexes.has(node)) visit(node);
  }

  return components;
}

export function unreachableProductionSources(entries: readonly string[]): string[] {
  const reachable = new Set<string>();
  const pending = entries.map((entry) => resolve(process.cwd(), entry));

  while (pending.length > 0) {
    const file = pending.pop()!;
    if (reachable.has(file)) continue;
    reachable.add(file);
    pending.push(...resolvedSourceImports(file));
  }

  return productionSources()
    .filter((file) => !workspacePath(file).startsWith("src/test/"))
    .filter((file) => !isTestSupportSource(file))
    .filter((file) => !reachable.has(file))
    .map(workspacePath)
    .sort();
}

export function isTestSupportSource(file: string): boolean {
  return /\.test-fixtures\.[^.]+$/.test(file);
}

export function cssSources(directory = SOURCE_ROOT): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return cssSources(path);
    return extname(path) === ".css" ? [path] : [];
  });
}

export function productionSources(directory = SOURCE_ROOT): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return productionSources(path);
    if (![".ts", ".tsx"].includes(extname(path))) return [];
    if (/\.test\.[^.]+$/.test(entry.name) || /\.d\.ts$/.test(entry.name)) return [];
    return [path];
  });
}

export function workspacePath(file: string): string {
  return relative(process.cwd(), file).replaceAll("\\", "/");
}
