# Cata Office SDK

## What this package is

Cata Office SDK is a Windows-oriented monorepo that combines the GenOffice editing engine with an Editor SDK compatibility service. It exposes the complete observed MCP discovery surface, owns file/session and revision coordination in C++, and delegates document, spreadsheet, and presentation operations to headless Cata kernels.

## Architecture

The public loopback gateway accepts JSON-RPC/MCP and renderer traffic. C++ validates requests, owns sessions, lifecycle, dispatch, resources, and the single mutation/revision sequence. A separately supervised KernelHost process operates on the canonical GenOffice models and persists OOXML packages. See [the architecture guide](docs/architecture.md).

## Current capability boundary

The frozen catalog makes all 193 observed tool definitions discoverable through `tools/list` (9 general, 49 document, 59 spreadsheet, and 76 presentation). Discovery is not an execution guarantee. The current C++ registry contains the 9 general handlers, all 49 document handlers, all 59 spreadsheet handlers, and 59 presentation handlers; production execution also depends on the selected handler, headless kernel command, persistence path, and runtime state. For example, `find` is registered but deliberately returns `-32601` in the production Cata runtime.

The compatibility coverage matrix conservatively keeps all 193 overall rows `planned` until every applicable gate is verified, including differential evidence. This does not mean that no implementation exists: component verification documents record implemented and exercised batches, including save/reopen work. It does mean this package does not claim complete behavioral parity. Start with the [SDK overview](docs/sdk/overview.md), the [coverage policy](editor-sdk/docs/compatibility/cata-193-tool-coverage.md), and the [complete generated tools reference](docs/sdk/tools.md).

## Repository layout

- `editor-sdk/`: C++20 compatibility gateway, protocol, lifecycle, dispatch, and compatibility evidence.
- `office-engine/`: GenOffice applications, headless kernels, package engines, and runtime assembler.
- `scripts/`: root bootstrap, build, test, run, and documentation workflows.
- `docs/`: package and SDK integration guides.
- `artifacts/`: generated build and staged runtime output; not source.

## Prerequisites

- Windows x64 with PowerShell.
- Node.js and npm versions accepted by the imported GenOffice workspace.
- Visual Studio 2022 Build Tools with C++ and CMake support, or a compatible CMake installation.
- Rust/Cargo for the XLSX sidecar.

## Quick start

Run these commands from the repository root:

```powershell
npm run bootstrap
npm run build
```

Bootstrap installs the GenOffice workspace dependencies and configures the Editor SDK CMake build. Build compiles the office engine, Rust sidecar, staged runtime, and Release compatibility executable.

## First authenticated SDK call

Start the supervised runtime with public bearer authentication enabled. The compatibility flag name is intentionally `--nono_auth`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run-sdk.ps1 -- --port 39099 --nono_auth --token local-development-token
```

The supervisor prints child output and uses the requested loopback port. Send the following complete initialize request to the gateway URL:

```powershell
$headers = @{ Authorization = 'Bearer local-development-token' }
$body = '{"jsonrpc":"2.0","id":12,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"cata-office-client","version":"1"}}}'
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:39099/mcp' -Headers $headers -ContentType 'application/json' -Body $body
```

If you select a different port, replace `39099`. The JSON response carries `result.sessionId`; JSON mode does not return an `Mcp-Session-Id` response header. See [HTTP and sessions](docs/sdk/http-and-sessions.md).

## Build

```powershell
npm run build
```

The root build defaults to `Release`. To select a configuration explicitly:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1 -Configuration Debug
```

## Test

```powershell
npm run test
npm run docs:check
```

The test workflow runs Editor SDK tests, GenOffice tests, and GenOffice type checking with the shared version-1 kernel fixtures.

## Run

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run-sdk.ps1 -Configuration Release
```

Arguments after `--` are passed to `editor_sdk_compat.exe`, for example `--port 39099` or `--nono_auth --token value`. The supervisor starts the gateway, waits up to 20 seconds for `/health`, then starts KernelHost; if either child exits, it stops the sibling.

## Runtime artifacts

`npm run build` creates `artifacts/editor-sdk-build/` and `artifacts/cata-runtime/`. The launcher creates `artifacts/sdk-work/` when the supervised runtime starts. Build-time manifest generation records `engine_build_id`, schema digest, codec versions, entry lengths, and entry digests; launch-time checks are narrower, as described in [process and runtime assembly](docs/sdk/process.md). Generated artifacts are not committed.

## Workbench integration

Integrators should launch through the root supervisor, treat the printed loopback URL and token as per-process configuration, initialize MCP, then use `tools/list` and `tools/call`. UI/renderers use the public `/localapi/*` routes; KernelHost-only `/internal/*` routes require private capabilities and are not client APIs. See [integration examples](docs/sdk/integration-examples.md).

## Documentation

- [Documentation index](docs/README.md)
- [Getting started](docs/getting-started.md)
- [SDK guide index](docs/sdk/overview.md)
- [Complete 193-tool reference](docs/sdk/tools.md)
- [Security model](docs/sdk/security.md)
- [Compatibility and versioning](docs/sdk/versioning.md)

Regenerate and verify documentation from the root:

```powershell
npm run docs:generate
npm run docs:check
```

## Security

The gateway binds to `127.0.0.1`. Public authentication is off by default for observed compatibility; production integrations should enable it, use a process-scoped token, and keep the gateway loopback-only. Kernel and renderer tokens are separate, generated by the supervisor, and must never be exposed to MCP clients. Read [the security guide](docs/sdk/security.md) before embedding the service.

## Provenance

This package includes a compatible reimplementation of the Cata Office editor service protocol. No third-party binaries, decompiler pseudocode, embedded archives, vendor templates, frontend bundles, or vendor UI assets are included. The office engine retains its GenOffice upstream lineage. Import identities and boundaries are recorded in [IMPORTS.md](IMPORTS.md) and [NOTICE](NOTICE).

## Licensing

Licensing is component-specific. `office-engine/` retains its Apache-2.0 license and notices. The root license map does not grant that license to the Editor SDK compatibility component and does not silently relicense it. See [LICENSE.md](LICENSE.md), the retained [GenOffice license](office-engine/LICENSE), and component notices before redistribution.
