import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

const LOCAL_IMPORT_PATTERN = /@import\s+"([^"]+)"\s*;/g;
const URL_IMPORT_PATTERN = /@import\s+url\s*\(/i;
const URL_SPECIFIER_PATTERN = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

export function readCssEntry(entry: string): string {
  return expandCssFile(resolve(entry), new Set<string>());
}

function expandCssFile(filePath: string, activePaths: Set<string>): string {
  const absolutePath = resolve(filePath);
  if (activePaths.has(absolutePath)) {
    throw new Error(`CSS import cycle detected at ${absolutePath}`);
  }

  const css = readFileSync(absolutePath, "utf8");
  if (URL_IMPORT_PATTERN.test(css)) {
    throw new Error(`CSS URL imports are not supported in ${absolutePath}`);
  }

  activePaths.add(absolutePath);
  try {
    let cursor = 0;
    let expanded = "";

    for (const match of css.matchAll(LOCAL_IMPORT_PATTERN)) {
      const matchIndex = match.index;
      const specifier = match[1];
      if (matchIndex === undefined || specifier === undefined) {
        continue;
      }
      if (URL_SPECIFIER_PATTERN.test(specifier) || isAbsolute(specifier)) {
        throw new Error(`CSS URL imports are not supported in ${absolutePath}: ${specifier}`);
      }

      expanded += css.slice(cursor, matchIndex);
      expanded += expandCssFile(resolve(dirname(absolutePath), specifier), activePaths);
      cursor = matchIndex + match[0].length;
    }

    return expanded + css.slice(cursor);
  } finally {
    activePaths.delete(absolutePath);
  }
}
