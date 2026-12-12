import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import {
  assertPackagedRustBinaryHasNoBuildMachinePaths,
  packagedRustBuildEnvironment,
} from "./packaged-rust-build.mjs";

const separator = "\x1f";
const repoRoot = `${os.homedir()}/work/catalyst`;

test("packaged Rust builds preserve encoded flags and remap machine paths", () => {
  const environment = packagedRustBuildEnvironment({
    PATH: "/usr/bin",
    CARGO_ENCODED_RUSTFLAGS: ["-C", "target-cpu=apple-m1"].join(separator),
  }, { repoRoot });

  assert.deepEqual(environment.CARGO_ENCODED_RUSTFLAGS.split(separator), [
    "-C",
    "target-cpu=apple-m1",
    "--remap-path-prefix",
    `${repoRoot}=/workspace`,
    "--remap-path-prefix",
    `${os.homedir()}=/build-home`,
  ]);
  assert.equal(environment.PATH, "/usr/bin");
});

test("packaged Rust builds reject ambiguous inherited RUSTFLAGS", () => {
  assert.throws(
    () => packagedRustBuildEnvironment({ RUSTFLAGS: "-C target-cpu=native" }, { repoRoot }),
    /require inherited RUSTFLAGS to use CARGO_ENCODED_RUSTFLAGS/u,
  );
});

test("packaged Rust binary verification rejects repository and home paths", () => {
  assert.doesNotThrow(() => assertPackagedRustBinaryHasNoBuildMachinePaths(
    Buffer.from("panic at /workspace/crates/core/src/lib.rs"),
    { repoRoot },
  ));
  assert.throws(
    () => assertPackagedRustBinaryHasNoBuildMachinePaths(
      Buffer.from(`panic at ${os.homedir()}/.cargo/registry/src/example.rs`),
      { repoRoot },
    ),
    /contains build-machine paths/u,
  );
});
