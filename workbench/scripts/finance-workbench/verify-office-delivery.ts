/** Runs the same Cata Office engines used by the desktop, against synthetic files. */
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  parseDocx,
  saveDocx,
  type SaveBlock,
} from "../../office/engine/packages/docx-engine/src/index";
import {
  openPptx,
  savePptx,
} from "../../office/engine/packages/pptx-engine/src/index";
import { XlsxSidecarClient } from "../../office/engine/apps/sheets/src/main/xlsx-sidecar-client";
import { saveWorkbookViaSidecar } from "../../office/engine/apps/sheets/src/gateway/xlsx-package-io";

async function main() {
  const fixtureRoot = resolve(process.argv[2] ?? "");
  const sidecar = resolve(process.argv[3] ?? "target/debug/xlsx-sidecar");
  const baseline = JSON.parse(
    await readFile(join(fixtureRoot, "baseline.json"), "utf8"),
  );
  const input = join(fixtureRoot, "outputs");
  const output = join(fixtureRoot, "cata-saved");
  await mkdir(output, { recursive: true });
  const doc = await parseDocx(await readFile(join(input, "brief.docx")));
  const title = doc.blocks.find((block) =>
    (
      block.runs?.map((run) => run.text).join("") ??
      block.previewText ??
      ""
    ).includes("FY2025 operating snapshot"),
  );
  assert(title?.originalXml);
  const order: SaveBlock[] = doc.blocks
    .filter((block) => !block.hidden && block.docxIndex !== null)
    .map((block) =>
      block === title
        ? {
            kind: "xml",
            docxIndex: block.docxIndex!,
            xml: block.originalXml!.replace(
              "FY2025 operating snapshot",
              "FY2025 reviewed operating snapshot",
            ),
          }
        : { kind: "original", docxIndex: block.docxIndex! },
    );
  const docBytes = await saveDocx(doc, order);
  await writeFile(join(output, "brief.docx"), docBytes);
  const reopenedDoc = await parseDocx(docBytes);
  assert(
    reopenedDoc.blocks.some((block) =>
      (
        block.runs?.map((run) => run.text).join("") ??
        block.previewText ??
        ""
      ).includes("FY2025 reviewed operating snapshot"),
    ),
  );
  assert(
    reopenedDoc.blocks.some((block) =>
      (
        block.runs?.map((run) => run.text).join("") ??
        block.previewText ??
        ""
      ).includes("Synthetic fixture FY2025"),
    ),
  );

  const deck = await openPptx(await readFile(join(input, "deck.pptx")));
  const text = deck.deck.slides[0].elements.find(
    (element) =>
      "text" in element &&
      element.text?.paragraphs.some((p) =>
        p.runs.some((run) => run.text.includes("FY2025 operating snapshot")),
      ),
  );
  assert(text && "text" in text && text.text);
  text.text.paragraphs[0].runs[0].text = "FY2025 reviewed operating snapshot";
  text.dirty = true;
  const deckBytes = await savePptx(deck);
  await writeFile(join(output, "deck.pptx"), deckBytes);
  const reopenedDeck = await openPptx(deckBytes);
  assert(
    reopenedDeck.deck.slides[0].elements.some(
      (element) =>
        "text" in element &&
        element.text?.paragraphs.some((p) =>
          p.runs.some(
            (run) => run.text === "FY2025 reviewed operating snapshot",
          ),
        ),
    ),
  );
  for (const [name, bytes] of deck.archive.entries)
    if (
      name.includes("/slideMasters/") ||
      name.includes("/slideLayouts/") ||
      name.includes("/theme/") ||
      name.endsWith(".rels")
    )
      assert.deepEqual(reopenedDeck.archive.entries.get(name), bytes, name);

  const client = new XlsxSidecarClient(sidecar);
  try {
    const workbookPath = join(input, "model.xlsx");
    const reads = ["Calc", "Summary", "Checks"].map((sheet) => ({
      sheet,
      range: { startRow: 1, endRow: 8, startColumn: 1, endColumn: 1 },
    }));
    const calculated: any = await client.recalcCells({
      path: workbookPath,
      edits: [],
      reads,
    });
    for (const [address, expected] of Object.entries(
      baseline.expectedOutputs,
    )) {
      const row = Number(address.slice(1)) - 1;
      const cell = calculated.cells.find(
        (cell: any) => cell.sheet === "Summary" && cell.row === row,
      );
      assert(
        cell?.isFormula && typeof cell.number === "number",
        JSON.stringify(cell),
      );
      assert(Math.abs(cell.number - Number(expected)) < 1e-8, address);
    }
    const edited: any = await client.recalcCells({
      path: workbookPath,
      edits: [{ sheet: "Inputs", row: 2, column: 1, input: "0.2" }],
      reads,
    });
    assert.equal(
      edited.cells.find(
        (cell: any) => cell.sheet === "Summary" && cell.row === 1,
      ).number,
      20,
    );
    const formulaValues = reads.map(({ sheet }) => ({
      sheetName: sheet,
      cells: edited.cells
        .filter((cell: any) => cell.sheet === sheet && cell.isFormula)
        .map((cell: any) => ({
          row: cell.row,
          column: cell.column,
          value:
            cell.number ??
            (cell.formatted === "TRUE"
              ? true
              : cell.formatted === "FALSE"
                ? false
                : cell.formatted),
        })),
    }));
    const saved = join(output, "model.xlsx");
    await saveWorkbookViaSidecar({
      client,
      sourcePath: workbookPath,
      targetPath: saved,
      edits: [
        {
          sheetName: "Inputs",
          row: 2,
          column: 1,
          writeValue: true,
          cell: { value: 0.2 },
        },
      ],
      formulaValues,
    });
    const reopened: any = await client.recalcCells({
      path: saved,
      edits: [],
      reads,
    });
    assert.equal(
      reopened.cells.find(
        (cell: any) => cell.sheet === "Summary" && cell.row === 1,
      ).number,
      20,
    );
    const report = {
      passed: true,
      scope:
        "3 synthetic Office files; real Cata parse/edit/save/reopen; 4 financial outputs plus a margin edit",
      engines: [
        "Cata DOCX engine",
        "Cata PPTX engine",
        "Cata XLSX gateway + IronCalc sidecar",
      ],
      baselineOutputs: baseline.expectedOutputs,
      editedProfit: 20,
      unmeasured: [
        "online model generation",
        "Cata Office GUI save integration",
        "Windows x64",
      ],
    };
    await writeFile(
      join(fixtureRoot, "cata-office-verification.json"),
      JSON.stringify(report, null, 2),
    );
    console.log(JSON.stringify(report, null, 2));
  } finally {
    client.stop();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
