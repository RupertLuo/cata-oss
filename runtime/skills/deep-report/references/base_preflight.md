# Base Preflight

Use the task location supplied by the harness or user and pass its `pipeline/`
child as `--workspace-root`. `start` creates only `plan/`, `research/`, `paper/`,
`review/`, `output/`, and `tmp/` beside Runner's saved progress.

## Run

Before running, inspect the request for already-known conditional dependencies.
Check applicable source access, credentials, and endpoint permission at startup;
for example, a Tushare request needs a real selected-endpoint call, not merely an
installed SDK. Check a newly introduced OCR or statistical-method dependency
before its first use. Do not install these conditional tools by default.

Run `runtime/runner.py preflight`. An exact `--font` requirement wins. Otherwise,
reuse the first candidate that passes the real chart and metadata checks:
Source Han Serif TC static Regular/Bold, SimSun, then KaiTi. Source Han uses its
native Bold; SimSun and KaiTi use explicit synthetic bold strength 2. A missing
Source Han weight does not outrank a valid system candidate. Only when all three
existing candidates fail may `--install-missing` obtain the missing default
Source Han static pair and license. `--font-bold` names an exact native bold
resource. Add `--offline` when downloads are prohibited; this does not imply
that the selected Python or shared dependency location is read-only. Supplied
paths may not be inside the task or Skill. Existing compatible packages are used
in place. If packages are missing and `--install-missing` is set, install them into
the selected `--python` interpreter first. If that interpreter actually refuses
package installation, reuse or create the shared standard venv and install the
fixed NumPy, Matplotlib, and Pillow combination there. A network failure remains
a network failure; changing the target interpreter does not repair it. The
offline route may install from wheel artifacts already below the shared pip
cache; it does not contact an index, and reports a cold cache as unavailable.
The returned `runtime.python` is the interpreter for document Preflight and later
Python-based formatting work.
`shared_paths` reports the user-level dependency and cache locations, while
`costs` separates new downloads, expanded files, current cache, and later reuse.
`supply` distinguishes reuse, download, selected-interpreter installation, and
shared-venv installation. Bytes written outside the shared root are reported as
unmeasured (`null`), not zero.

If Runner cannot start because CPython is absent, use an existing host shell or
system command to determine OS and architecture, then obtain the matching
python-build-standalone `install_only_stripped` CPython in the same user-level
shared dependency location. Do not require Python to discover that Python is
missing. Resume Runner with `--python` pointing to that interpreter; neither the
system PATH nor the managed host runtime needs to change.

The fixed probe performs a known NumPy calculation, verifies the selected
resource metadata and required glyphs, renders a real Chinese PNG with
Matplotlib, and reopens the image with Pillow. The result retains the selected
family, resource paths and face indexes, native or synthetic bold mode, skipped
candidates and supply action in `font_selection`/`font_context`. Retain
`font_context` as Base diagnostic detail and pass the exact `font_selection`
unchanged to document Preflight. A first successful run reports
`HOST_CHECK_REQUIRED`. Then:

1. Use the host's actual search and source-opening capabilities.
2. View the returned `chart` and describe the visible Chinese title, labels, and bars.
3. Run a small check in two fresh Agent contexts and retain their distinct context IDs.
4. Save those actual results as an ordinary JSON object and rerun with `--host-report`.

```json
{
  "source_access": {
    "status": "PASS",
    "detail": "what was searched and opened",
    "evidence": {"query": "...", "opened_url": "https://..."}
  },
  "image_inspection": {
    "status": "PASS",
    "detail": "what was visibly checked",
    "evidence": {"chart": "the exact returned chart path"}
  },
  "independent_contexts": {
    "status": "PASS",
    "detail": "what each fresh context returned",
    "evidence": {
      "context_ids": ["first actual ID", "second actual ID"],
      "results": [
        {"context_id": "first actual ID", "result": "first returned value"},
        {"context_id": "second actual ID", "result": "second returned value"}
      ]
    }
  },
  "conditional_dependencies": {
    "status": "PASS",
    "detail": "request inspected; no conditional dependency is already applicable",
    "evidence": {"applicable": [], "results": []}
  }
}
```

When request-known conditions apply, list each name in `applicable` and add one
matching result with `name`, `status: PASS`, a nonempty `detail`, and actual-call
`evidence`. A failed conditional check uses the ordinary top-level failure
category and blocks base PASS. If a professional owner introduces a new
condition later, check it before use and record any failure through Runner's
existing owner technical stop and recovery path.

Record a failed call with its observed `category`: `missing`,
`broken_installation`, `permission`, `credential`, `unavailable`, or
`resource_invisible`.
Repair only that cause and rerun the affected check; repeated installation is not
a generic repair. If the fixed document probe later rejects the selected default
font, Runner returns that rejection to Base Preflight. Base excludes every
document-rejected candidate, selects the next eligible default (supplying Source
Han only after existing candidates are exhausted), and reruns the chart probe.
An exact user-specified font is never replaced this way. A base PASS intentionally remains at `PREFLIGHT` with
`invoke_document_preflight`. Continue with
[`document_preflight.md`](document_preflight.md). It does not establish document
readiness or any professional verdict, and it cannot open PLAN by itself.
