# External Model Sidecar Resolution Design

## Problem

Catalyst now downloads the FunASR model component into a per-user runtime cache. The
FunASR executable and Nano sidecar remain inside the installed application. The live
finalization path still derives the sidecar path from `models_dir`, which only worked
when the models and executables were bundled beneath the same FunASR directory.

With external models, `finish-live` repeatedly verifies the model files and then looks
for a sidecar beside the downloaded component. The missing sidecar is treated as a
retryable transport failure, so a meeting stays in `finalizing` indefinitely and the UI
continues to show “会议正在保存”.

## Requirements

- Keep model files in the external per-user runtime component cache.
- Do not duplicate model files or `models/manifest.json` in FunASR runtime release
  archives. Runtime archives contain executable code, native libraries, configuration
  templates, licenses, and release metadata only.
- Resolve the Nano sidecar from the installed FunASR executable layout.
- Support both packaged layouts:
  - macOS: `funasr` and `funasr-nano-sidecar` are siblings.
  - Windows: `bin/catalyst-funasr.exe` and
    `bin/nano/catalyst-funasr-nano-sidecar.exe` share the same FunASR package root.
- Apply the same resolution rule to CLI live finalization, live recovery, and the native
  backend so every entry point works with external models.
- Treat a missing or unlaunchable sidecar as a terminal configuration/transport error
  instead of retrying forever.
- Preserve the existing model cache and release build caches.

## Design

Add one platform-aware helper that accepts the actual FunASR program path and returns
the packaged Nano sidecar path. The CLI passes `args.front()` through this helper rather
than deriving an executable from `config.models_dir`. Native backend construction uses
the configured FunASR executable/package location through the same rule. Model paths
remain independent and are passed only as the sidecar `--model-root` argument.

The Windows and macOS packaging scripts stop staging `models/`. The canonical release
verifier requires the platform executable, Nano sidecar, native libraries, config, and
licenses, and rejects any bundled `models/` directory. Workbench continues to obtain the
unchanged model payload through its separately signed runtime-component lock and rewrites
the user config to that component's absolute path.

The sidecar client will retain retry behavior for a transport that was successfully
created and later disconnected. Failures that occur while locating or launching the
configured sidecar will be surfaced as `NanoFatalTransportError`, allowing
`finish-live` and recovery to fail promptly with the existing stable error contract.
This prevents future packaging mistakes from creating an infinite “saving” state.

## Alternatives Considered

1. Copy the sidecar into every downloaded model component. Rejected because executable
   delivery, signing, and model lifecycle would become coupled, and every model update
   would duplicate platform binaries.
2. Add a new `sidecar_path` field to the generated JSON config. This is workable but
   expands the configuration contract unnecessarily when the sidecar already has a
   deterministic relationship to the FunASR executable.
3. Resolve relative to the FunASR executable. Selected because it matches both existing
   package layouts and leaves the model cache independently replaceable.

## Testing

- Unit-test macOS and Windows path derivation without requiring either host platform.
- Reproduce external `models_dir` in a CLI test and assert the packaged sidecar path is
  selected instead of a cache-adjacent path.
- Test that a missing sidecar becomes a fatal error and does not repeatedly invoke the
  transport factory.
- Run the focused Nano pipeline/CLI tests, then the full FunASR test suite.
- Rebuild both platform runtimes, inject them into the existing Catalyst vendor/cache
  flow, and verify packaged paths, signatures, and a real macOS `finish-live` recovery.
- Assert that both runtime archives contain no `models/` entries and remain usable with
  an external model component.

## Release Impact

After the runtime fix is built, both Catalyst packages must be rebuilt using the existing
Rust, Node, Electron, downloaded model-component, and signing caches. Existing user model
caches and captured meeting audio remain valid and must not be deleted. Builds run in the
existing cache-warm FunASR checkout and Workbench hotfix worktree.
