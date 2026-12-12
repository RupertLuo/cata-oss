<!-- Boundary: Standalone Skill third-party notice; records vendored-source attribution and compatibility naming, and does not define Catalyst product or release behavior. -->

# Third-party notices

## Vendored presentation engine

The deterministic implementation under `scripts/presentation_engine/`, its design references under `references/presentation-engine/`, and its static resources under `assets/presentation-engine/` contain the internally vendored presentation engine derived from the open-source repository `hugohe3/ppt-master`, audited at commit `24da34f4522f3bdb2ee7b03ebf1b717234c3ccbc`.

- Upstream author: Hugo He
- Upstream license: MIT
- License text: `assets/licenses/ppt-engine-MIT.txt`
- Frozen source aggregate fingerprint: `bc616c6293f004fa3e42bb6a6451088218be71d4d29aa26b7f400c49a6510688`
- Internalized on: 2026-07-20

The vendored engine is an implementation dependency, not a separately exposed Skill or product identity. Its original `SKILL.md` was preserved as `references/presentation-engine/upstream-skill-reference.md` for provenance and regression review, so only the root `catalyst-ppt-pro/SKILL.md` is active. New artifacts use the `catalyst.ppt-pro.*` namespace; readers retain the historical `ppt-master.*` aliases solely so existing task artifacts remain resumable.

The upstream aggregate fingerprint above identifies the frozen provenance baseline, not the current patched tree. Catalyst reliability changes to the vendored engine are enumerated in `assets/licenses/presentation-engine-patches.json` with per-file upstream/current SHA-256 values and purposes; no undeclared change is part of the supported overlay.

The Catalyst financial workflow, artifact contracts, density rules, financial quality gates, benchmark cases and user-facing identity are original work in this standalone Skill.

Selected reliability improvements may be adapted after the frozen baseline without advancing the aggregate provenance fingerprint. The numeric SVG slide-roster fix is derived from upstream commit `7b8c47b2a64f13433b076ba33ba78fdb4321a964`; strict OPC relationship validation and fail-closed delivery state are adapted from upstream commit `aef630cccccda7d874866cfaf82f23ede5902886`; transactional import publication, actual notes-part preservation, tolerant missing-media localization, and reflected text-frame semantics are adapted from upstream commit `d936c19062f732eb6630d7d159f5d48e1f715133`. Multilingual theme-font routing is adapted from upstream commit `5e2115aa58dc6014e07a4e34a0b15fa0a7e6d69b`; explicit preserve/reflow/split text-flow behavior is adapted from upstream commits `8a5416ac78ebf9f581d5f29ada2409d419b116c1` and `3e54e96fc63261630d62204a9caa8ca41175f560`; per-run mixed-font width headroom is adapted from upstream commit `1293a2457748dc0cf1991b6cb8df0db51ca540bf`. Every affected file and current hash is declared in `assets/licenses/presentation-engine-patches.json`.

Picture shadow/glow round-trip and clipped-picture carrier support are adapted from upstream commits `272e6f773c258fe0ce5b7502be99a7edc995f8a0`, `3997d028778d133fcf22b30122e00d8495cd9051`, `c20844e05fe92d09d9e240eb4ebf88f47b3b09c1`, and `beb5b2da1ed10bc49eee587b32a5c0a63cd4fbaa`; fail-closed outer-shadow import is adapted from `53324fea65e802aa85f3425a39a031d08d90cde2`. Reversible radial point focus is adapted from `3740034d9a8aa7c66616df7b982d68000472a2c4` and `b49f35913e9c1b1e318c0cbb41c0623d45b27ca7`. The controlled low-confidence chart-template semantic fallback is adapted from `230910bf05d485b977cc1786b62e8e7b6b4b72e8`, `29dfd625be2b18c6b0002b79f150bf4835426074`, and `a6f38bececf66ca307b7d1f3af78674d1092bf08` while retaining Catalyst's existing financial template library and portable asset resolution.
