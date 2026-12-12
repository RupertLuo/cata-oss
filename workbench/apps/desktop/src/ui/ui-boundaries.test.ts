import { readdirSync, readFileSync } from "node:fs";
import { extname, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const SOURCE_ROOT = resolve(process.cwd(), "src");
const BASE_UI_IMPORT = /(?:from|import)\s*["']@base-ui\/react(?:\/[^"']*)?["']/;
const FORBIDDEN_UI_IMPORT = /(?:from|import)\s*["'][^"']*\/(?:features|local-backend|state|platform)\//;

describe("Cata UI import boundaries", () => {
  it("keeps Base UI behind src/ui", () => {
    const offenders = productionSources()
      .filter((file) => !isUiSource(file))
      .filter((file) => BASE_UI_IMPORT.test(readFileSync(file, "utf8")))
      .map(workspacePath);

    expect(offenders).toEqual([]);
  });

  it("keeps src/ui independent from business and platform layers", () => {
    const offenders = productionSources()
      .filter(isUiSource)
      .filter((file) => FORBIDDEN_UI_IMPORT.test(readFileSync(file, "utf8")))
      .map(workspacePath);

    expect(offenders).toEqual([]);
  });
});

function productionSources(directory = SOURCE_ROOT): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return productionSources(path);
    if (![".ts", ".tsx"].includes(extname(path))) return [];
    if (/\.test\.[^.]+$/.test(entry.name) || /\.d\.ts$/.test(entry.name)) return [];
    return [path];
  });
}

function isUiSource(file: string): boolean {
  return workspacePath(file).startsWith("src/ui/");
}

function workspacePath(file: string): string {
  return relative(process.cwd(), file).replaceAll("\\", "/");
}
