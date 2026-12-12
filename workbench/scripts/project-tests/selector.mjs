import { globSync } from "node:fs";

const PROFILES = new Set(["quick", "affected", "module", "source-complete"]);
const TEST_FILE = /(?:^|\/)(?:tests\/[^/]+\.rs|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/u;

function assertObject(value, location) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${location} must be an object`);
  }
}

function stableStrings(values, location) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw new Error(`${location} must be an array`);
  const result = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`${location} must contain non-empty strings`);
    }
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function repositoryPath(value, location) {
  if (
    value.startsWith("/") ||
    value.startsWith("./") ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    value.includes("\\") ||
    value.split("/").includes("..") ||
    value.split("/").includes("")
  ) {
    throw new Error(`${location} must be a canonical repository-relative path`);
  }
  return value;
}

function repositoryPaths(values, location) {
  return stableStrings(values, location).map((value) => repositoryPath(value, location));
}

function globExpression(pattern) {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      if (pattern[index + 2] === "/") {
        expression += "(?:.*/)?";
        index += 2;
      } else {
        expression += ".*";
        index += 1;
      }
    } else if (character === "*") {
      expression += "[^/]*";
    } else if (character === "?") {
      expression += "[^/]";
    } else {
      expression += /[.\+^${}()|[\]\\]/u.test(character) ? `\\${character}` : character;
    }
  }
  return new RegExp(`${expression}$`, "u");
}

function matchesAny(path, patterns) {
  return patterns.some((pattern) => globExpression(pattern).test(path));
}

function pathRelativeToSuite(path, suite) {
  if (suite.entry.cwd === ".") return path;
  const prefix = `${suite.entry.cwd}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

function withCargoTargets(args, targets) {
  const targetArgs = targets.flatMap((target) => ["--test", target]);
  const separatorIndex = args.indexOf("--");
  if (separatorIndex === -1) return [...args, ...targetArgs];
  return [
    ...args.slice(0, separatorIndex),
    ...targetArgs,
    ...args.slice(separatorIndex),
  ];
}

function withoutCargoTargetSelectors(args) {
  const separatorIndex = args.indexOf("--");
  const cargoArgs = separatorIndex === -1 ? args : args.slice(0, separatorIndex);
  const libtestArgs = separatorIndex === -1 ? [] : args.slice(separatorIndex);
  const result = [];
  for (let index = 0; index < cargoArgs.length; index += 1) {
    if (cargoArgs[index] === "--lib") continue;
    if (cargoArgs[index] === "--bin" || cargoArgs[index] === "--test") {
      index += 1;
      continue;
    }
    result.push(cargoArgs[index]);
  }
  return [...result, ...libtestArgs];
}

function suiteForTestPath(catalog, path) {
  const candidates = catalog.suites.filter((suite) => {
    if (!matchesAny(path, suite.sourceScopes)) return false;
    const relativePath = pathRelativeToSuite(path, suite);
    if (relativePath === null) return false;
    if (suite.entry.testPatterns) {
      return matchesAny(relativePath, suite.entry.testPatterns)
        && !matchesAny(relativePath, suite.entry.excludeTestPatterns ?? []);
    }
    return TEST_FILE.test(relativePath);
  });
  if (candidates.length !== 1) {
    throw new Error(
      candidates.length === 0
        ? `quick test path ${path} does not identify a catalog test`
        : `quick test path ${path} identifies multiple catalog suites`,
    );
  }
  return candidates[0];
}

function expandedCommand(suite, { profile, paths, explicitSuite }) {
  const command = {
    command: suite.entry.command,
    args: [...suite.entry.args],
    cwd: suite.entry.cwd,
  };
  if (profile === "quick" && paths.length > 0) {
    const relativePaths = paths.map((path) => pathRelativeToSuite(path, suite));
    if (relativePaths.some((path) => path === null)) {
      throw new Error(`quick paths cannot be expressed from suite ${suite.id} cwd`);
    }
    if (suite.adapter === "vitest" || suite.adapter === "node-test") {
      return { ...command, args: [...command.args, ...relativePaths] };
    }
    if (suite.adapter === "cargo-test") {
      const targets = relativePaths.map((path) => {
        const match = /(?:^|\/)tests\/([^/]+)\.rs$/u.exec(path);
        if (!match) throw new Error(`quick path ${path} cannot be safely narrowed with cargo test`);
        return match[1];
      });
      return {
        ...command,
        args: withCargoTargets(withoutCargoTargetSelectors(command.args), targets),
      };
    }
  }

  if (suite.entry.testPatterns) {
    const included = new Set();
    for (const pattern of suite.entry.testPatterns) {
      const files = globSync(pattern, { cwd: suite.entry.cwd }).sort();
      if (files.length === 0) throw new Error(`suite ${suite.id} test pattern matched no files: ${pattern}`);
      for (const file of files) included.add(file.replaceAll("\\", "/"));
    }
    const excluded = new Set();
    for (const pattern of suite.entry.excludeTestPatterns ?? []) {
      const files = globSync(pattern, { cwd: suite.entry.cwd }).sort();
      if (files.length === 0) {
        throw new Error(`suite ${suite.id} exclude test pattern matched no files: ${pattern}`);
      }
      for (const file of files) {
        const normalized = file.replaceAll("\\", "/");
        if (!included.has(normalized)) {
          throw new Error(
            `suite ${suite.id} exclude test pattern matched a file outside its includes: ${normalized}`,
          );
        }
        excluded.add(normalized);
      }
    }
    const matched = [...included].filter((file) => !excluded.has(file)).sort();
    if (matched.length === 0) throw new Error(`suite ${suite.id} test patterns selected zero files`);
    if (suite.adapter === "cargo-test") {
      const targets = matched.map((file) => {
        const match = /(?:^|\/)tests\/([^/]+)\.rs$/u.exec(file);
        if (!match) {
          throw new Error(`suite ${suite.id} test pattern cannot be safely narrowed with cargo test: ${file}`);
        }
        return match[1];
      });
      return {
        ...command,
        args: withCargoTargets(command.args, targets),
      };
    }
    return { ...command, args: [...command.args, ...matched] };
  }

  if (explicitSuite || paths.length === 0) return command;

  const relativePaths = paths.map((path) => pathRelativeToSuite(path, suite));
  if (relativePaths.some((path) => path === null)) return command;

  if (profile === "affected") return command;
  return command;
}

function addReason(reasonsById, suiteId, reason) {
  const reasons = reasonsById.get(suiteId) ?? new Set();
  reasons.add(reason);
  reasonsById.set(suiteId, reasons);
}

function propagateEdges(catalog, reasonsById) {
  const queue = catalog.suites.filter((suite) => reasonsById.has(suite.id));
  for (let index = 0; index < queue.length; index += 1) {
    const source = queue[index];
    for (const edge of source.selectionEdges) {
      const wasSelected = reasonsById.has(edge);
      addReason(reasonsById, edge, `selection-edge:${source.id}`);
      if (!wasSelected) queue.push(catalog.suitesById.get(edge));
    }
  }
}

function selectQuick(catalog, selection, reasonsById, pathsById) {
  if (selection.suiteIds.length === 0 && selection.testPaths.length === 0) {
    throw new Error("quick requires at least one explicit suite ID or test path");
  }
  for (const id of selection.suiteIds) {
    if (!catalog.suitesById.has(id)) throw new Error(`quick references unknown suite ${id}`);
    addReason(reasonsById, id, `explicit-suite:${id}`);
  }
  for (const path of selection.testPaths) {
    if (globSync(path).length !== 1) throw new Error(`quick test path ${path} must identify one existing file`);
    const suite = suiteForTestPath(catalog, path);
    addReason(reasonsById, suite.id, `explicit-test:${path}`);
    const paths = pathsById.get(suite.id) ?? [];
    paths.push(path);
    pathsById.set(suite.id, paths);
  }
}

function selectAffected(catalog, selection, reasonsById, pathsById) {
  if (selection.changedFiles.length === 0) {
    throw new Error("affected requires at least one changed repository-relative file");
  }
  const unknown = [];
  for (const path of selection.changedFiles) {
    let matched = false;
    if (TEST_FILE.test(path)) {
      try {
        const suite = suiteForTestPath(catalog, path);
        matched = true;
        addReason(reasonsById, suite.id, `test-owner:${path}`);
        pathsById.set(suite.id, [...(pathsById.get(suite.id) ?? []), path]);
      } catch (error) {
        if (!/does not identify a catalog test/u.test(error.message)) throw error;
      }
    } else {
      for (const suite of catalog.suites) {
        if (!matchesAny(path, suite.sourceScopes)) continue;
        matched = true;
        addReason(reasonsById, suite.id, `source-scope:${path}`);
        const paths = pathsById.get(suite.id) ?? [];
        paths.push(path);
        pathsById.set(suite.id, paths);
      }
    }
    for (const rule of catalog.selectionRules) {
      if (!matchesAny(path, rule.patterns)) continue;
      matched = true;
      for (const id of rule.selectSuites) addReason(reasonsById, id, `selection-rule:${rule.id}:${path}`);
    }
    if (!matched) unknown.push(path);
  }
  if (unknown.length > 0) {
    pathsById.clear();
    for (const suite of catalog.suites) {
      if (suite.sourceComplete) {
        addReason(reasonsById, suite.id, `unknown-boundary:${unknown.join(",")}`);
      }
    }
    return `unknown changed path requires source-complete approval: ${unknown.join(", ")}`;
  }
  propagateEdges(catalog, reasonsById);
  return null;
}

function selectModules(catalog, selection, reasonsById) {
  if (selection.modules.length === 0) throw new Error("module requires at least one explicit module");
  for (const module of selection.modules) {
    const matches = catalog.suites.filter((suite) => suite.module === module);
    if (matches.length === 0) throw new Error(`module references unknown module ${module}`);
    const required = matches.filter((suite) => suite.sourceComplete);
    if (required.length === 0) {
      throw new Error(`module ${module} has no required source suites; use quick with an explicit suite ID`);
    }
    for (const suite of required) addReason(reasonsById, suite.id, `explicit-module:${module}`);
  }
}

function assertUnusedInputs(profile, selection) {
  const allowed = {
    quick: new Set(["suiteIds", "testPaths"]),
    affected: new Set(["changedFiles"]),
    module: new Set(["modules"]),
    "source-complete": new Set(),
  }[profile];
  for (const [key, values] of Object.entries(selection)) {
    if (values.length > 0 && !allowed.has(key)) throw new Error(`${profile} does not accept ${key}`);
  }
}

function planSuite(suite, reasons, command) {
  return {
    id: suite.id,
    owner: suite.owner,
    module: suite.module,
    adapter: suite.adapter,
    proves: [...suite.proves],
    doesNotProve: [...suite.doesNotProve],
    command,
    reasons: [...reasons],
    sharedResources: suite.sharedResources.map((resource) => ({ ...resource })),
    qualification: {
      targets: [...suite.qualification.targets],
      features: [...suite.qualification.features],
      tools: [...suite.qualification.tools],
      capabilities: [...suite.qualification.capabilities],
      external: [...suite.qualification.external],
      ...(suite.qualification.targetSkips ? {
        targetSkips: suite.qualification.targetSkips.map((targetSkip) => ({
          target: targetSkip.target,
          testNames: [...targetSkip.testNames],
        })),
      } : {}),
    },
    resultPolicy: { ...suite.resultPolicy },
  };
}

export function selectSuites(catalog, options) {
  assertObject(catalog, "catalog");
  assertObject(options, "selection options");
  const { profile } = options;
  if (!PROFILES.has(profile) || !catalog.profiles.includes(profile)) {
    throw new Error(`unknown project test profile ${String(profile)}`);
  }
  const selection = {
    suiteIds: stableStrings(options.suiteIds, "suiteIds"),
    testPaths: repositoryPaths(options.testPaths, "testPaths"),
    changedFiles: repositoryPaths(options.changedFiles, "changedFiles"),
    modules: stableStrings(options.modules, "modules"),
  };
  assertUnusedInputs(profile, selection);

  const reasonsById = new Map();
  const pathsById = new Map();
  let approvalReason = null;
  if (profile === "quick") selectQuick(catalog, selection, reasonsById, pathsById);
  if (profile === "affected") approvalReason = selectAffected(catalog, selection, reasonsById, pathsById);
  if (profile === "module") selectModules(catalog, selection, reasonsById);
  if (profile === "source-complete") {
    approvalReason = "source-complete execution requires explicit approval";
    for (const suite of catalog.suites) {
      if (suite.sourceComplete) addReason(reasonsById, suite.id, "profile:source-complete");
    }
  }
  if (reasonsById.size === 0) throw new Error(`${profile} selected zero suites`);

  const explicitSuites = new Set(selection.suiteIds);
  const plan = {
    profile,
    selection,
    requiresSourceCompleteApproval: approvalReason !== null,
    suites: catalog.suites
      .filter((suite) => reasonsById.has(suite.id))
      .map((suite) =>
        planSuite(
          suite,
          reasonsById.get(suite.id),
          expandedCommand(suite, {
            profile,
            paths: pathsById.get(suite.id) ?? [],
            explicitSuite: explicitSuites.has(suite.id),
          }),
        ),
      ),
  };
  if (approvalReason !== null) plan.approvalReason = approvalReason;
  return plan;
}
