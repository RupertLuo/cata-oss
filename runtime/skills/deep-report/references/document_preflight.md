# Document Preflight

Run this only after base Preflight returns `PASS`. The fixed fixture and the
later Paper Formatter use the same Pandoc citeproc, bundled APA7 CSL, LaTeX
template, base-selected CJK resources and bold mode, and selected LaTeX engine. A fixed
fixture PASS proves that work can start; it does not approve a later report.

## First call: discovery and actual host capabilities

Read all host Skill lists before deciding whether a Word entry point exists.
Cover every list page and every host declaration source; built-in, user-installed,
and private entries all participate. Do not filter by publication status, require
a fixed Skill name, or treat an installed Skill, editor, or program name as a
callable capability. From the complete lists, read only the relevant Skills,
their necessary references, and their invocation instructions in full. If any
list or relevant instruction cannot be read completely, record discovery as
`INCOMPLETE` with the cause. Do not report either capability as absent and do not
continue to a fallback until discovery is complete.

Call the discovered Word production and pagination entry points separately, using
their actual instructions. Save each actual call, error, correction, result, and
artifact in one ordinary JSON report. A failing first call gets one diagnosed retry
only when the complete error or produced artifact supports a legal correction.
Record that correction and its basis on the retry. When no such correction is
legal, record `retry_not_run_reason`; do not invent a retry. There is no third
blind attempt.

Pass the report to `runtime/runner.py document-preflight` with `--word-report`:

```json
{
  "skill_discovery": {
    "status": "COMPLETE",
    "detail": "all paginated Skill registries and relevant instructions were read",
    "sources": [
      {
        "name": "host Skill registry",
        "status": "COMPLETE",
        "detail": "all pages and declaration sources were read",
        "evidence": {"pages": [1, 2]}
      }
    ],
    "relevant_skills": [
      {
        "name": "the discovered Word-capability Skill",
        "source": "built-in, user-installed, or private host declaration",
        "status": "COMPLETE",
        "detail": "the Skill, required references, and invocation instructions were read",
        "evidence": {"instructions": ["SKILL.md", "word-call.md"]}
      }
    ]
  },
  "production": {
    "status": "PASS",
    "entry_point": "provided",
    "detail": "the public Word producer created the fixed DOCX",
    "evidence": {"docx": "task-local absolute path to the fixed DOCX"},
    "attempts": [
      {
        "call": {
          "entry_point": "the discovered production entry point",
          "arguments": {"source": "the fixed sample", "output": "the fixed DOCX path"}
        },
        "status": "PASS",
        "detail": "the documented production call completed",
        "evidence": {"docx": "task-local absolute path to the fixed DOCX"}
      }
    ]
  },
  "pagination": {
    "status": "PASS",
    "entry_point": "provided",
    "detail": "the public Word renderer paginated that DOCX",
    "evidence": {
      "source_docx": "the exact DOCX path",
      "pdf": "task-local absolute path to its pagination PDF"
    },
    "attempts": [
      {
        "call": {
          "entry_point": "the discovered pagination entry point",
          "arguments": {"source_docx": "the exact DOCX path"}
        },
        "status": "FAIL",
        "detail": "the first documented call returned the complete error",
        "evidence": {"error": "the complete error"}
      },
      {
        "call": {
          "entry_point": "the discovered pagination entry point",
          "arguments": {"source_docx": "the exact DOCX path", "corrected_option": "value"}
        },
        "status": "PASS",
        "detail": "the corrected call paginated the fixed DOCX",
        "evidence": {
          "source_docx": "the exact DOCX path",
          "pdf": "task-local absolute path to its pagination PDF"
        },
        "correction": "the specific corrected argument",
        "basis": "the relevant invocation instruction or complete error"
      }
    ]
  },
  "supply": [
    {
      "dependency": "a dependency supplied outside Runner",
      "action": "installed",
      "downloaded_bytes": null
    }
  ],
  "word_font": {
    "status": "PASS",
    "detail": "the actual Word renderer used the selected CJK family and effective bold mode",
    "evidence": {"pdf": "the pagination PDF whose actual regular and bold output was checked"}
  }
}
```

For a `PASS`, the final production call's `arguments.output` must match
`evidence.docx`, and the final pagination call's `arguments.source_docx` must
match `evidence.source_docx`; Runner rejects mismatched call and artifact paths.
For `PASS` or `FAIL`, each capability and pagination continuation's top-level
evidence must equal its final attempt evidence.
For a failing `word_font` check, use the same one-or-two `attempts` sequence (or
`retry_not_run_reason`), retain non-empty inspection evidence, and set
`font_candidate_rejected` to `true` only when that evidence proves the selected
CJK family or bold mode is unqualified; the evidence must name that Base-selected
`candidate` and actual CJK target text. Under `check: cjk_text_mapping`, its
`expected_family` must match the Base-selected `family` or `word_family`, and it
must include exactly one of `observed_family` or an `observed_families` list. Any
observed family differing from the selection proves a mixed or complete fallback;
an empty mapping or any `<unresolved>` span keeps the check failed but does not by
itself prove fallback. Under `check: cjk_bold_effect`, evidence must include
`expected_bold: true` and `observed_bold: false`. A known selected-family alias is
not a mapping failure.
The top-level evidence must equal the final attempt's evidence, and
`font_candidate_rejected` must match that evidence. Use `false` otherwise.
Invocation, path, naming, DengXian, Times New Roman, and Courier New
failures keep the selected CJK candidate unchanged. Runner retains the complete
`word_font` result with the other host capability histories.
Before selecting a pagination fallback, a failed call must likewise name the
selected DOCX; a continuation failure must name the retained fallback DOCX.
Use `UNAVAILABLE`, `entry_point: not_provided`, and an empty `attempts` list only
when complete discovery found no callable entry point. A failed call uses `FAIL`;
after the one diagnosed retry fails, or when no supported correction exists,
Runner retains the complete attempt history and selects only that capability's
fallback. Production uses Pandoc; pagination uses the supplied or discovered
LibreOffice. A production failure does not select or install LibreOffice, and a
pagination failure does not reject host production. Every selected fallback must
pass the same fixed-artifact checks before the result can pass.

Pandoc applies the fixed editable DOCX structure. It embeds the selected Source
Han TC static Regular/Bold pair; SimSun and KaiTi remain renderer-visible system
fonts and use explicit synthetic bold. Harness-produced Word must make the same
selected family and bold mode visible, then verify both rendered weights.
LibreOffice produces only a Word pagination copy; that copy is never the formal PDF.
When Pandoc produces the fallback DOCX before a harness pagination call, Runner
first returns `HOST_CHECK_REQUIRED` with that DOCX path. Paginate that exact file,
then add `pagination.continuation` with its own `status`, `detail`, `evidence`, and
`attempts` in the same shape as above. This preserves the original capability
check instead of overwriting it. The continuation is a new call on the retained
DOCX, not a retry of an earlier successful call; if it fails, its own sequence gets
at most one diagnosed retry. A failed continuation selects LibreOffice while
retaining both histories. On success, its evidence must name the retained DOCX
and PDF; rerun Runner with the updated report.

On Windows and macOS, Word and LaTeX receive Base Preflight's exact
`font_selection`; on macOS that selection is Source Han Serif TC, because SimSun
and KaiTi are Windows system fonts.
Document Preflight does not reopen the default search or force a shared Source
Han copy. Leave `--word-font` unset normally; it cannot replace the selected
resource. If the fixed document exposes a family, bold or renderer-visibility
failure, retain that failure and the unchanged selection. Base Preflight owns
any repaired or replacement selection. Runner records a fixed-probe rejection,
asks Base Preflight to exclude that candidate, and reruns the chart check before
rerunning the document check with the replacement. An exact user-specified font
stops for repair instead of falling through to defaults. When the selected route
uses host Word production, obtain a fresh host DOCX (and fresh host pagination
when applicable) before resuming the document check. Verify native or synthetic bold in the
actual Word pagination output and LaTeX PDF. A filename, DOCX family declaration
or readable fallback text is insufficient. Preserve simplified/traditional
text, Times New Roman, Courier New, and reject DengXian. Missing resources or
renderer visibility remain a concrete Preflight failure.

## Dependencies and outputs

Reuse compatible Pandoc and XeLaTeX/Tectonic in place. Pass explicit executable
paths only when discovery cannot find them. Document Preflight uses the exact
`runtime.python` selected by base Preflight for package checks and the fixed
probe. Missing packages install into that interpreter when it accepts installs;
otherwise the same shared venv is reused or extended. Reuse the exact external,
shared or system CJK resources selected by Base Preflight. The selected interpreter must import pypdf,
pypdfium2 and Pillow. A missing LaTeX engine resumes with Tectonic in the same
shared root; its package cache stays under the reported shared cache. A missing
LibreOffice is relevant only when the harness cannot paginate.
`--install-missing` authorizes required supply; actual selected-Python and shared
location writes are attempted separately and retain their real failure reasons.
On Windows x86-64, first run each discovered `soffice` candidate with
`--headless --version`; reuse the first runnable existing or shared installation.
When none is runnable and installation is authorized, download the official
LibreOffice 26.8.0 x86-64 MSI into the shared cache and use Windows Installer's
non-interactive administrative expansion (`/a`, `/qn`, `TARGETDIR`) into the
versioned shared dependency directory. Verify the expanded executable by running
it, then paginate the retained DOCX through the normal fixed probe. Do not launch
the interactive installer, modify global `PATH`, or treat MSI success or an
executable filename as a PASS. Offline work may expand a cached MSI; without a
cached MSI it stops with the concrete network restriction. Retain the MSI action,
downloaded and expanded byte counts, executable path, and installer log; unknown
measurements remain `null`.
On macOS, LibreOffice is discovered but never supplied. When no runnable `soffice`
is found and the harness cannot paginate, document Preflight stops and asks for
`brew install --cask libreoffice` before it is rerun.
The base `--offline` setting independently prohibits downloads while allowing
existing executables, interpreters, archives, and cached wheel artifacts to be
reused. A failed document Preflight retains completed script and Agent supply
records, including unmeasured (`null`) byte counts.

The fixed result is written below `tmp/preflight/document/`. It contains the
editable DOCX, internal TeX, LaTeX formal PDF, Word pagination PDF, and every
page rendered to PNG. The checks cover Chinese regular/bold text, Times New
Roman, used Courier New text, TeX math, editable Word math, a long six-column
table, vertical cell alignment, a real image, APA citation and references, A4,
12pt, 2.54 cm margins, double spacing, PDF structure, and all page images.
The reported costs list Tectonic compilation growth separately as
`cache_growth_bytes`; rerunning a new task against the warm shared installation
reports no new growth.
When base Preflight recorded network access as disabled, Tectonic uses
`--only-cached` against a task-local copy of the existing shared cache; an absent
or incomplete cache stops Preflight. A read-only selected Python does not by
itself force this cached-only policy.
The successful result reports `font_selection`, its skipped candidates and
native/synthetic mode together with that cache directory and policy in `latex_cache`;
it reports the selected routes in `word_routes` and retains discovery and every
host call in `host_capabilities`. Pass these values unchanged to the Paper
Formatter so FORMAT reuses the verified routes and same warm cache without
network access, a cold per-task cache, or a new route choice based on the first
failed host call. In particular, pass the exact verified LibreOffice executable;
Formatter neither rediscovers it nor downloads or expands the MSI again.

Any required failure remains in `PREFLIGHT` with its cause and continuation.
After `PASS`, visually inspect every returned LaTeX and Word page image through
the harness image viewer, then record the Pipeline PREFLIGHT owner result. PLAN
must not open from a hand-written receipt or from only one successful route.
