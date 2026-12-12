import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const testOnlyDirectories = new Set(["benches", "examples", "test", "tests"]);

test("Rust outbound clients retain public and system CA trust through workspace reqwest", async () => {
  const manifest = await readFile(join(root, "Cargo.toml"), "utf8");
  const workspace = manifest.split("[workspace.dependencies]")[1]?.split(/\n\[/u)[0];
  assert.ok(workspace, "workspace dependencies must exist");
  const reqwest = workspace.match(/^reqwest\s*=\s*\{([^}]+)\}/mu)?.[1];
  assert.ok(reqwest, "workspace must own reqwest");
  assert.match(reqwest, /"rustls-tls"/u, "retain bundled public roots");
  assert.match(reqwest, /"rustls-tls-native-roots"/u, "retain system roots");
  for (const owner of ["release-runtime", "selected-channel", "broker-reports", "core-service"]) {
    const source = await readFile(join(root, "crates", owner, "Cargo.toml"), "utf8");
    const dependencies = source.split("[dependencies]")[1]?.split(/\n\[/u)[0];
    assert.match(dependencies ?? "", /^reqwest\.workspace\s*=\s*true\s*$/mu, owner);
  }
});

async function productionRustSources(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        return testOnlyDirectories.has(basename(path)) ? [] : productionRustSources(path);
      }
      return entry.isFile() && entry.name.endsWith(".rs") ? [path] : [];
    }),
  );
  return paths.flat();
}

test("production Rust clients inherit normal system routing", async () => {
  const violatingPaths = [];
  for (const path of await productionRustSources(join(root, "crates"))) {
    if (/\.no_proxy\s*\(/.test(await readFile(path, "utf8"))) {
      violatingPaths.push(path.slice(root.length + 1));
    }
  }
  assert.deepEqual(
    violatingPaths,
    [],
    `forced direct routing found in: ${violatingPaths.join(", ")}`,
  );
});

test("the retired release proxy module remains absent", async () => {
  await assert.rejects(
    access(join(root, "crates", "release-runtime", "src", "proxy.rs")),
    { code: "ENOENT" },
  );
});
