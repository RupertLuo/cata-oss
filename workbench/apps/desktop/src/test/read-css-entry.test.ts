import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readCssEntry } from "./read-css-entry";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("readCssEntry", () => {
  it("expands nested local imports at their original positions", () => {
    const directory = createTemporaryDirectory();
    writeFileSync(
      join(directory, "entry.css"),
      '.entry-before {}\n@import "./owner.css";\n.entry-after {}\n',
    );
    writeFileSync(
      join(directory, "owner.css"),
      '.owner-before {}\n@import "./nested.css";\n.owner-after {}\n',
    );
    writeFileSync(join(directory, "nested.css"), ".nested {}\n");

    expect(readCssEntry(join(directory, "entry.css"))).toBe(
      ".entry-before {}\n"
      + ".owner-before {}\n"
      + ".nested {}\n"
      + "\n.owner-after {}\n"
      + "\n.entry-after {}\n",
    );
  });

  it("rejects a cycle using the resolved absolute import path", () => {
    const directory = createTemporaryDirectory();
    writeFileSync(join(directory, "entry.css"), '@import "./owner.css";\n');
    writeFileSync(join(directory, "owner.css"), '@import "./entry.css";\n');

    expect(() => readCssEntry(join(directory, "entry.css"))).toThrow(
      /CSS import cycle.*entry\.css/,
    );
  });

  it("rejects URL imports instead of silently skipping inaccessible CSS", () => {
    const directory = createTemporaryDirectory();
    writeFileSync(
      join(directory, "entry.css"),
      '@import url("https://example.com/external.css");\n',
    );

    expect(() => readCssEntry(join(directory, "entry.css"))).toThrow(
      /URL imports are not supported/,
    );
  });
});

function createTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "catalyst-css-entry-"));
  temporaryDirectories.push(directory);
  return directory;
}
