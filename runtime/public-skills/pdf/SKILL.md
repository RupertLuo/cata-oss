---
name: pdf
description: >-
  Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging multiple PDFs into one, splitting PDFs apart, rotating pages, adding watermarks, creating new PDFs, filling PDF forms, encrypting/decrypting PDFs, extracting images, and OCR on scanned PDFs to make them searchable. If the user mentions a .pdf file or asks to produce one, use this skill.
---

# PDF Processing Guide

## Catalyst Desktop Contract

This skill must work inside Catalyst desktop on macOS and Windows. Local PDF libraries, OCR packages, Poppler-style utilities, form editors, and command-line PDF helpers are optional enhancements unless the product runtime explicitly bundles and verifies them.

Do not install dependencies during a user workflow, do not require POSIX shell syntax, and do not create one-off workspace scripts as the primary implementation path. If local PDF tooling is unavailable, use Catalyst file preview, selected file text and linked-source text, built-in extraction where available, and clearly state any OCR, form, or visual-editing limitation.

`reference.md` is an advanced library reference for developer tasks. Do not use its Python or command-line examples as the default Catalyst desktop workflow unless the user explicitly asks for code/library guidance and accepts that environment setup is outside the packaged product path.

## Default Workflow

1. **Classify the PDF task**: reading, extraction, table cleanup, page manipulation, form handling, OCR, or new PDF delivery.
2. **Use product context first**: prefer files already imported into the workspace, selected evidence files and source links, file preview, and existing deterministic tools.
3. **Avoid shell-dependent probing**: do not start by checking for local packages or running platform-specific commands. Treat any local helper as an optional enhancement after the core workflow is already viable.
4. **Preserve traceability**: when extracting factual content, keep page numbers, document titles, and source paths in the notes or output.
5. **Degrade explicitly**: if scanned content needs OCR or precise visual manipulation and no verified helper exists, deliver the extractable text/metadata plus a short limitation note and next step.

## Task Guidance

| Task | Preferred Catalyst Path | If Helpers Are Missing |
|------|-------------------------|------------------------|
| Read or summarize a PDF | selected evidence files and source links, file preview, imported text | Summarize only extractable text and state unreadable sections |
| Extract tables | Catalyst table parser output from selected files when available | Produce a best-effort Markdown/CSV table with source page notes |
| Merge, split, rotate, watermark | Verified bundled or host PDF tool | Provide exact requested operation plan and ask for a verified PDF editor/runtime |
| Fill forms | Existing form metadata or verified document tool | Return field map, intended values, and manual fill instructions |
| OCR scanned pages | `tools/ocr/catalyst-ocr-cli.mjs` with the configured SiliconFlow PaddleOCR-VL model | Mark OCR as unavailable and ask for OCRed PDF/text export |
| Create a PDF | Prefer DOCX/HTML/Markdown source plus verified renderer | Deliver Markdown/HTML source and state PDF render limitation |

## Extraction Standards

- Keep page references whenever possible: `p. 3`, `pp. 5-7`, or the closest available section heading.
- Distinguish original text from model interpretation.
- For tables, preserve units, currencies, periods, footnotes, and row/column labels before normalizing values.
- Do not silently drop blank, image-only, or unreadable pages; note them in the output.
- For investment materials, never treat extracted text as verified if the source page is unavailable or unreadable.

## Editing Standards

PDF editing is often lossy. Prefer editing the source document (`.docx`, `.pptx`, spreadsheet, Markdown, or HTML) and then rendering a new PDF through a verified runtime.

If the only available file is a PDF:

- Do simple page operations only through verified tools.
- For content edits, produce a precise change list keyed by page and section.
- If the user needs a final polished file and no verified PDF editor is available, deliver an editable source draft instead of claiming that a PDF was changed.

## OCR and Scanned Documents

For image-only PDFs, first report whether text extraction produced meaningful content. If OCR is needed, use the injected Node runtime to run the first-party CLI at `tools/ocr/catalyst-ocr-cli.mjs` with a workspace-relative `--file`, `--task ocr`, and `--format markdown`. In Windows PowerShell, invoke a quoted runtime path with `&`; on macOS/Linux, execute the injected runtime directly. Use `--help` for the full CLI contract.

The CLI uses official PaddleOCR-VL task prompts: `OCR:`, `Table Recognition:`, `Formula Recognition:`, `Chart Recognition:`, `Spotting:`, and `Seal Recognition:`. If OCR is unavailable, do not block the whole task; continue with available metadata, visible filenames, user-provided context, and a request for an OCRed export when exact text is required.

## Forms and Signatures

For forms, identify fields, expected values, validation constraints, and signing requirements. Do not forge signatures or bypass document protections. If a form tool is unavailable, provide a fill checklist and ask the user to complete the final form in a trusted PDF editor.

## QA Checklist

- [ ] Source file path/name is recorded.
- [ ] Page references are preserved where possible.
- [ ] Extracted text and model analysis are separated.
- [ ] Tables keep units, dates, labels, and footnotes.
- [ ] OCR or visual-rendering limitations are stated when relevant.
- [ ] Final deliverable claims match what was actually created.
