import os from "node:os";

const RUSTFLAG_SEPARATOR = "\x1f";

export function packagedRustBuildEnvironment(environment, { repoRoot }) {
  const existingRustFlags = environment.RUSTFLAGS?.trim() || "";
  if (existingRustFlags && !environment.CARGO_ENCODED_RUSTFLAGS?.trim()) {
    throw new Error(
      "Packaged Rust builds require inherited RUSTFLAGS to use CARGO_ENCODED_RUSTFLAGS.",
    );
  }

  const buildMachinePaths = packagedRustBuildMachinePaths({ repoRoot });
  const remapFlags = buildMachinePaths.flatMap(({ source, destination }) => [
    "--remap-path-prefix",
    `${source}=${destination}`,
  ]);
  const inherited = environment.CARGO_ENCODED_RUSTFLAGS?.trim()
    ? environment.CARGO_ENCODED_RUSTFLAGS.split(RUSTFLAG_SEPARATOR).filter(Boolean)
    : [];

  return {
    ...environment,
    CARGO_ENCODED_RUSTFLAGS: [...inherited, ...remapFlags].join(RUSTFLAG_SEPARATOR),
  };
}

export function assertPackagedRustBinaryHasNoBuildMachinePaths(bytes, { repoRoot }) {
  const leaked = packagedRustBuildMachinePaths({ repoRoot })
    .map(({ source }) => source)
    .filter((source) => bytes.includes(Buffer.from(source)));
  if (leaked.length > 0) {
    throw new Error("Packaged Rust binary contains build-machine paths.");
  }
}

function packagedRustBuildMachinePaths({ repoRoot }) {
  return [
    { source: repoRoot, destination: "/workspace" },
    { source: os.homedir(), destination: "/build-home" },
  ];
}
