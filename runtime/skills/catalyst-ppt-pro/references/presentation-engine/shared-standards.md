<!-- Boundary: Frozen upstream design/format reference copied for the standalone Skill. Standard-Package-Frozen-Reference: non-executable. -->

> Standard-package rule: this file is design/format background only. Commands or instructions involving `confirm_ui`, `live-preview`, local web servers, image-search or image-generation backends, credential files, `.ppt-master`, package installation, or repository-relative execution are historical and must not be executed. Follow `SKILL.md`, `references/generation-main-chain.md`, `references/strategist-contract.md`, and `references/host-capability-boundary.md` when they conflict.

# Shared Technical Standards

Compatibility router for the split SVG technical specifications. Runtime routes load the core plus only the modules triggered by the current lock and page features.

| Scope | Authority | Trigger |
|---|---|---|
| XML/SVG foundation, compatibility, page closure, grouping | [`shared-standards-core.md`](./shared-standards-core.md) | Always for SVG authoring |
| Advanced effects and geometry | [`svg-effects.md`](./svg-effects.md) | Corresponding effect or geometry is used |
| Preset patterns and native chart/table metadata | [`native-data-interface.md`](./native-data-interface.md) | Corresponding native-data interface is used |
| Master/Layout/placeholder structure | [`pptx-structure-interface.md`](./pptx-structure-interface.md) | `pptx_structure.mode: structured` |

**Hard rule**: This file is a routing pointer, not a combined runtime authority. Do not load every conditional module by default.
