import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));

test("generator failure exits nonzero after removing both disposable directories", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "catalyst-protocol-check-test-"));
  try {
    const result = spawnSync(process.execPath, [join(scriptDir, "check-protocol.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: sandbox,
        CATALYST_PROTOCOL_GENERATOR_EXECUTABLE: join(sandbox, "missing-generator"),
      },
    });

    assert.notEqual(result.status, 0);
    assert.deepEqual(
      readdirSync(sandbox).filter((name) =>
        name.startsWith("catalyst-protocol-") || name.startsWith("catalyst-protocol-target-")),
      [],
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("generator signal exits nonzero after removing both disposable directories", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "catalyst-protocol-signal-test-"));
  const generator = join(sandbox, "signal-generator.mjs");
  writeFileSync(generator, 'process.kill(process.pid, "SIGTERM");\n');
  try {
    const result = spawnSync(process.execPath, [join(scriptDir, "check-protocol.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: sandbox,
        CATALYST_PROTOCOL_GENERATOR_SCRIPT: generator,
      },
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SIGTERM/);
    assert.deepEqual(
      readdirSync(sandbox).filter((name) =>
        name.startsWith("catalyst-protocol-") || name.startsWith("catalyst-protocol-target-")),
      [],
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
