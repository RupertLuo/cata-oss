# Word private-corpus compatibility gate

This gate exercises Word layout and field behavior that is not represented by the
checked-in synthetic fixtures. The source document is private: keep it outside the
repository and supply its path only through `OFFICE_COMPAT_DOCX`.

## Safe inventory baseline

The inspector reports hashes and structural counts only; it never prints document
text or the input path. The current private-corpus baseline is:

| Metric                                  | Baseline |
| --------------------------------------- | -------: |
| Microsoft Word page count (Windows COM) |      105 |
| Current renderer page count (Windows)   |      106 |
| Citation fields                         |      122 |
| All fields                              |      248 |
| Tables                                  |       28 |
| XML paragraphs                          |    1,184 |

The remaining one-page renderer delta is tracked as a Windows layout risk. It is
not hidden by changing font or line-spacing constants: the bibliography has the
same 125 physical lines and four-page span as Word, while the remaining difference
accumulates across isolated body wrapping and table-row differences.

## Automated structural check

Run the synthetic inspector tests on every platform:

```sh
npm run test:compat:word
```

Run the private inventory locally without copying the input into the worktree:

```powershell
$env:OFFICE_COMPAT_DOCX = '<private-corpus>/reference.docx'
npm run compat:word:private
```

Compare the resulting SHA-256 and counts with the approved local baseline. Store
screenshots, COM exports, and geometry JSON only below the ignored
`.local-compat/` directory.

## Windows visual checks

Build the standalone Docs app and Shell before collecting evidence. Review at
least these content-free checkpoints:

- page 1: fixed paper height and the intentional cover-page whitespace;
- page 3: body line pitch and page boundary;
- pages 9-10: the first table that crosses a page boundary;
- citation region: nested `BIBLIOGRAPHY`/`HYPERLINK` display with 122 citation
  fields retained;
- dynamic table boundaries: no clipped rows, duplicate source rows, or gaps
  counted as table rows;
- table 14: six source rows and stable row geometry;
- bibliography: 125 physical lines over four pages, with the Western/CJK pitch
  groups retained.

The production Windows run currently has a maximum page-boundary drift below one
CSS pixel and no boundary outliers. Windows substitutes the unavailable `Kaiti SC`
face with the bundled `STKaiti` compatibility font; this substitution is part of
the Windows baseline and must not be serialized as direct OOXML formatting.

## macOS status

macOS remains unverified. Do not reuse Windows pixel or pagination numbers as a
macOS baseline: CoreText font selection and metrics must be collected separately
on the Mac build. Structural counts and field round-tripping are platform-neutral,
but visual approval requires independent macOS screenshots and geometry.
