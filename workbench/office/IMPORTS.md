# Cata Office migration imports

This directory records the source inventory frozen on 2026-08-15 for the Cata Office migration.

| Original path | Workbench destination | License/provenance |
| --- | --- | --- |
| `editor-sdk/**` | External retirement archive | The original C++ component was archived outside the Workbench tree when the product adopted editor-only delivery; its initial import remains recorded in the inventory. |
| `office-engine/**` | `office/engine/**` | Component-local `LICENSE` and `NOTICE` remain in the mapped source inventory. |
| Root `README.md`, `LICENSE.md`, and `NOTICE` | `office/provenance/**` | Preserved as migration provenance. |

`source-inventory.json` is schema version 1. It records the Cata Office source repository commit, every included path, byte length, SHA-256 checksum, inclusion/exclusion rules, and aggregate totals. Those checksums describe the immutable initial import at Workbench commit `0cd63da0692a1cd02a66dceb9a8a3a4db76afc31`; they are not a checksum contract for the later, intentionally adapted `office/**` working tree. The migration input at the sibling `cata-office-sdk` repository is read-only and is not a Workbench build dependency.

The inventory intentionally excludes Git metadata, dependency caches, build products, CMake output, executables, logs, and generated screenshots. Regenerate it only during an explicit migration using `scripts/cata-office/source-inventory.mjs --sdk-root <source> --write office/source-inventory.json`. `--verify-import` is an initial-import gate and must be run against that historical snapshot (or a new, freshly imported snapshot), not against a tree after integration commits have modified the imported code. Later Workbench migrations are proven separately by their audited source commit and Git tree identity.

## pnpm resolution baseline

The nested npm lockfile was removed when the engine joined the Workbench pnpm workspace. `pnpm-workspace.yaml` uses pnpm's parent-qualified `overrides` syntax (for example, `@genoffice/docs>@tiptap/core`) to preserve every direct Cata edge whose imported npm resolution differs from pnpm's fresh semver solve. These overrides apply only below the named `@genoffice/*` importer, so they cannot change the corresponding dependency edge for Workbench packages or other Cata packages. Packages that use Node APIs (or are typechecked with Node-aware Vitest globals) now declare `@types/node`, pinned to the imported 24.13.3 baseline, rather than relying on nested npm hoisting; `@genoffice/electron-utils` likewise declares its Electron type/runtime import and stays on imported Electron 41.7.1. Shell now explicitly declares its `@genoffice/project-store` import, while sheets declares the imported `@types/pngjs` 6.0.5 package and its directly imported Univer packages (`engine-formula`, `sheets`, and `sheets-ui`) at the imported 0.25.1 baseline. `scripts/tests/cata-office-workspace.test.mjs` audits both the scoped override table and the resulting root lockfile; peer-context suffixes in pnpm lock entries are intentionally ignored because they describe the resolved peer set, not a different package version.

`allowBuilds` remains explicit at the root: `esbuild` is allowed because its postinstall selects the host binary needed by Vite/electron-vite builds; `electron` and `protobufjs` are denied to avoid install-time binary downloads and unnecessary generated output. The existing `electron-winstaller` policy remains allowed for its explicit Windows packaging use.

The engine-root direct dependencies transferred into the Workbench root are exact pins rather than floating semver ranges, preserving the imported npm resolutions for `ws`, Playwright, ESLint, Globals, and `typescript-eslint`.

The frozen Sheets XLSX baseline still addresses `office/engine/node_modules/tsx`, an npm-hoisted location. `tools/run-sheets-tests.mjs` creates a temporary directory link to the Sheets package-local `tsx` only for that test process and removes it afterward, keeping the imported test bytes intact. The Shell electron-builder assertion was updated solely to assert the intentionally migrated pnpm distribution commands.

## Cargo selection boundary

The XLSX sidecar is a member of the root Cargo workspace so it shares the pinned root Rust toolchain, target directory, and `Cargo.lock`. It must nevertheless remain a separate Cargo selection from the pre-existing Workbench crates. The sidecar's imported ZIP/Calamine graph enables `flate2`'s `zlib-rs` backend, while the existing Workbench graph uses the Rust/miniz backend for the same `flate2 1.1.9` package identity. A combined workspace selection would unify those features and change the Workbench compression backend.

Production, CI, and release automation must therefore never select the Workbench crates and `xlsx-sidecar` together. Use these locked commands:

```powershell
cargo test --workspace --exclude xlsx-sidecar --locked
cargo build --workspace --exclude xlsx-sidecar --locked
cargo test -p xlsx-sidecar --locked
cargo build --release -p xlsx-sidecar --locked
```

Both selections still resolve exclusively through the root `Cargo.lock` and pinned root toolchain; no nested lock or workspace boundary is permitted. An unqualified combined `cargo test --workspace` or `cargo build --workspace` is diagnostic only and is not a production or acceptance gate. Task 7 must carry this exact split into CI and Windows release scripts rather than introducing a combined Cargo selection.
