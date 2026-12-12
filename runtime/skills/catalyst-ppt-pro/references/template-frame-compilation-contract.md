<!-- Boundary: Catalyst PPT Pro template-frame semantic contract; defines role selection and
portable compilation outputs, not Workbench storage, Local API, Runtime, or product UI. -->

# Reusable customer-template Frame Pack contract

## Purpose

Compile one uploaded customer PPTX once, outside every presentation-generation task, into a bounded
portable resource. Later generation may choose and repeat its frames but must not semantically scan
the full source deck again.

## Role semantics

The compiler emits exactly one `cover` and one `body`, plus zero or one `toc`, `section`, and
`ending`. It never emits more than five frames.

- `cover`: opening identity surface with a safe title/date area.
- `body`: the single most reusable institutional content shell. It exposes a title area and the
  largest safe content region; source cards, charts, tables, prose, and business examples are not
  reusable structure.
- `toc`: explicit agenda or contents surface, only when the source contains one.
- `section`: chapter divider, only when the source contains one.
- `ending`: closing or contact surface, only when the source contains one.

Role selection is deterministic and uses indexed OOXML text/shape facts without rendering: `cover`
is slide 1; `ending` directly checks the last slide for an explicit closing/contact signal; `toc`
checks only the first 12 slides for contents/agenda or repeated chapter-plus-page-number signals;
`section` is the first sparse chapter-divider signal; and `body` is the first content page after that
divider, or the first content page when no divider exists. Required roles remain distinct and
optional roles remain `null` when no high-confidence signal exists. The model does not read the
inventory or write role numbers, Master/Layout identities, paths, hashes, safe-area coordinates, or
package manifests. Deterministic tools derive the complete pack from the OOXML graph.

## Clean-frame boundary

A frame preserves the effective Theme, Master, Layout, recurring brand assets, title position,
protected regions, and usable blank area. It does not preserve the selected source page's business
content. Slide-local prose and numbers are always removed. For `cover`, `toc`, `section`, and
`ending`, the compiler may promote the selected page's non-text visual shell after stripping text.
For `body`, it may promote only a full-canvas background, title-band visuals, and elements outside
the derived content safe area; charts, tables, diagrams, cards, and example-specific images
intersecting the content area are removed. This deterministic promotion is recorded as clean Frame
structure; the compiler never retains an undocumented copied business page.

Every emitted prototype root declares:

```text
data-catalyst-frame-clean="true"
data-catalyst-frame-role="cover|body|toc|section|ending"
data-pptx-master="<effective-master-key>"
data-pptx-layout="<effective-layout-key>"
```

The body frame must expose both a title safe area and a content safe area. The cover frame must expose
a title safe area. Every other present role exposes at least one safe area. Safe areas are compiler
facts bounded by the slide canvas; they are not model-authored geometry.

On every generated structured `body` page, the compiled content safe area is the authoritative usable
body canvas. The page root must copy it unchanged into `data-layout-content-box`; authoring may choose
any composition inside that box but must not create a second inset body frame. Geometry validation
measures width and bottom utilization relative to this compiled area. This invariant does not expand
the compiler-owned safe area or permit content to enter protected brand, header, or footer regions.

## Portable package

The root manifest is `frame-pack.json`, schema `catalyst.ppt-template-frame-pack.v1`. Durable identity
is the pair `(source_pptx.sha256, compiler_version)`. The manifest binds:

- source SHA-256 and byte length;
- compiler version and slide size;
- all five role keys, with absent optional roles encoded as `null`;
- effective Master/Layout identity and source slide for each present role;
- clean prototype and safe areas for each present role;
- native-structure and brand-profile paths;
- every portable file's relative path, SHA-256, and byte length;
- non-negative deterministic stage timings.

Paths are forward-slash relative paths beneath the pack root. Absolute paths, `..`, backslashes,
symlinks, duplicate file rows, undeclared files, hash drift, and unknown fields fail closed.

## Generation boundary

Generation receives a Core-validated Frame Pack, not the uploaded source as semantic reference. It
validates identity, installs the portable workspace, and maps pages to available roles. `body` is
repeatable. Optional roles are used only when both present and required by the current story.

Missing, stale, invalid, or unsupported packs stop before deck Thread creation and require explicit
recompilation. Generation never falls back to cold source analysis and never silently changes to
`style-only`.
