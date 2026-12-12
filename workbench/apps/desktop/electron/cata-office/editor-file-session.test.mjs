import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { read, utils, write } from "xlsx";
import { convertDelimitedWorkbook } from "./delimited-conversion.mjs";
import { validateCsvShape, CSV_MAX_BYTES } from "./delimited-limits.mjs";

import {
  CataOfficeEditorFileSessionError,
  createCataOfficeEditorFileSessions,
} from "./editor-file-session.mjs";

async function fixture(name = "report.docx", bytes = Buffer.from("PK\x03\x04fixture")) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cata-office-session-"));
  const filePath = path.join(directory, name);
  await writeFile(filePath, bytes);
  return {
    directory,
    filePath,
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("opens an Office package as a canonical Main-process session", async (t) => {
  const input = await fixture();
  t.after(() => input.cleanup());
  const sessions = createCataOfficeEditorFileSessions({
    sessionIdFactory: () => "session-1",
  });

  const opened = await sessions.open(input.filePath);
  const loaded = await sessions.load(opened.id);

  assert.deepEqual(opened, {
    canonicalPath: await realpath(input.filePath),
    id: "session-1",
    kind: "document",
    revision: 0,
    digest: "sha256:102855d599837ca8258d565736139b711e301989df39f506468076decfea1dac",
  });
  assert.deepEqual(Buffer.from(loaded.bytes), Buffer.from("PK\x03\x04fixture"));
  assert.equal(loaded.revision, 0);
  assert.equal(sessions.close(opened.id), true);
  assert.equal(sessions.close(opened.id), false);
});

test("saves atomically through a revision-bound session", async (t) => {
  const input = await fixture();
  t.after(() => input.cleanup());
  const sessions = createCataOfficeEditorFileSessions({
    sessionIdFactory: () => "session-1",
    temporaryIdFactory: () => "temporary-1",
  });
  const opened = await sessions.open(input.filePath);

  const saved = await sessions.save(opened.id, {
    expectedRevision: 0,
    bytes: Buffer.from("PK\x03\x04updated"),
  });

  assert.equal(saved.revision, 1);
  assert.notEqual(saved.digest, opened.digest);
  assert.deepEqual(await readFile(input.filePath), Buffer.from("PK\x03\x04updated"));
  await assert.rejects(
    () =>
      sessions.save(opened.id, {
        expectedRevision: 0,
        bytes: Buffer.from("PK\x03\x04stale"),
      }),
    (error) =>
      error instanceof CataOfficeEditorFileSessionError &&
      error.code === "STALE_REVISION",
  );
});

test("fails closed when a file changes outside the editor", async (t) => {
  const input = await fixture();
  t.after(() => input.cleanup());
  const sessions = createCataOfficeEditorFileSessions({
    sessionIdFactory: () => "session-1",
  });
  const opened = await sessions.open(input.filePath);
  await writeFile(input.filePath, Buffer.from("PK\x03\x04external"));

  await assert.rejects(
    () =>
      sessions.save(opened.id, {
        expectedRevision: 0,
        bytes: Buffer.from("PK\x03\x04editor"),
      }),
    (error) =>
      error instanceof CataOfficeEditorFileSessionError &&
      error.code === "EXTERNAL_MODIFICATION",
  );
  assert.deepEqual(await readFile(input.filePath), Buffer.from("PK\x03\x04external"));
});

test("rejects paths, formats, and bytes outside the Office editor boundary", async (t) => {
  const input = await fixture("notes.txt", Buffer.from("text"));
  t.after(() => input.cleanup());
  const sessions = createCataOfficeEditorFileSessions();

  await assert.rejects(() => sessions.open("relative.docx"), /absolute/u);
  await assert.rejects(() => sessions.open(input.filePath), /supports only/u);
});

test("edits CSV as a workbook and atomically saves CSV with its encoding and line endings", async (t) => {
  const input = await fixture("market.CSV", Buffer.from('\ufeff代码,公司,备注\r\n000001,中文,"逗号,引号"\r\n'));
  t.after(() => input.cleanup());
  const sessions = createCataOfficeEditorFileSessions();
  const opened = await sessions.open(input.filePath);
  assert.equal(opened.kind, "spreadsheet");
  const loaded = await sessions.load(opened.id);
  const workbook = read(loaded.bytes, { type: "buffer" });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  assert.equal(sheet.A2.v, "000001");
  assert.equal(sheet.B2.v, "中文");
  sheet.B2 = { t: "s", v: '更新"公司\n第二行' };
  const edited = write(workbook, { type: "buffer", bookType: "xlsx" });
  const saved = await sessions.save(opened.id, { expectedRevision: 0, bytes: edited });
  assert.equal(saved.revision, 1);
  const bytes = await readFile(input.filePath);
  assert.equal(bytes.toString(), '\ufeff代码,公司,备注\r\n000001,"更新""公司\n第二行","逗号,引号"\r\n');
  assert.deepEqual((await sessions.load(opened.id)).bytes, edited);
  await sessions.save(opened.id, { expectedRevision: 1, bytes: edited });
  await writeFile(input.filePath, "external,data");
  await assert.rejects(
    sessions.save(opened.id, { expectedRevision: 2, bytes: edited }),
    { code: "EXTERNAL_MODIFICATION" },
  );
  assert.equal((await readFile(input.filePath)).toString(), "external,data");
});

test("CSV retains literal formulas and permits empty files", async (t) => {
  for (const text of ["", '000001,"=1+1",001.20']) {
    const input = await fixture("data.csv", Buffer.from(text));
    t.after(() => input.cleanup());
    const sessions = createCataOfficeEditorFileSessions();
    const opened = await sessions.open(input.filePath);
    const loaded = await sessions.load(opened.id);
    const workbook = read(loaded.bytes, { type: "buffer" });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (text) {
      assert.equal(sheet.B1.v, "=1+1");
      assert.equal(sheet.B1.f, undefined);
    }
    await sessions.save(opened.id, { expectedRevision: 0, bytes: loaded.bytes });
    const saved = (await readFile(input.filePath)).toString();
    assert.equal(saved, text ? "000001,=1+1,001.20" : "");
  }
});

test("CSV refuses multi-sheet saves and unsupported encodings without modifying the source", async (t) => {
  const input = await fixture("data.csv", Buffer.from("code,value\n000001,10"));
  t.after(() => input.cleanup());
  const sessions = createCataOfficeEditorFileSessions();
  const opened = await sessions.open(input.filePath);
  const loaded = await sessions.load(opened.id);
  const workbook = read(loaded.bytes, { type: "buffer" });
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([["extra"]]), "Extra");
  await assert.rejects(sessions.save(opened.id, {
    expectedRevision: 0, bytes: write(workbook, { type: "buffer", bookType: "xlsx" }),
  }), /一个工作表/u);
  assert.equal((await readFile(input.filePath)).toString(), "code,value\n000001,10");
  await writeFile(input.filePath, Buffer.from([0xff, 0xfe, 0x61, 0x00]));
  await assert.rejects(sessions.open(input.filePath), /UTF-8/u);
});

test("TSV and legacy spreadsheets cannot enter the editable file session", async (t) => {
  const sessions = createCataOfficeEditorFileSessions();
  for (const extension of ["tsv", "xls", "xlsm"]) {
    const input = await fixture(`data.${extension}`);
    t.after(() => input.cleanup());
    await assert.rejects(sessions.open(input.filePath), /只读/u);
  }
});

test("CSV parsing leaves Main responsive and rejects concurrent conversions", async () => {
  const bytes = Buffer.from(("12345,".repeat(9) + "12345\n").repeat(20_000));
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 5);
  try {
    const conversion = convertDelimitedWorkbook("import", bytes);
    await assert.rejects(convertDelimitedWorkbook("import", bytes), /另一个 CSV/u);
    const result = await conversion;
    assert.ok(result.bytes.length > bytes.length);
    assert.ok(ticks > 0, "Main timers must run while the worker converts");
  } finally { clearInterval(timer); }
});

test("oversized CSV is rejected before reading and excess cells preserve the source", async (t) => {
  const input = await fixture("large.csv", Buffer.from(("1,".repeat(9) + "1\n").repeat(30_000)));
  t.after(() => input.cleanup());
  await assert.rejects(createCataOfficeEditorFileSessions().open(input.filePath), /超出内嵌编辑上限/u);
  assert.equal((await readFile(input.filePath)).length, 600_000);
  const sessions = createCataOfficeEditorFileSessions({ fileSystem: {
    realpath: async value => value,
    lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: CSV_MAX_BYTES + 1 }),
    readFile: async () => { assert.fail("oversized input must not be read"); },
  } });
  await assert.rejects(sessions.open(input.filePath), /超出内嵌编辑上限/u);
  // Limits count real CSV fields, not delimiters inside quoted values.
  assert.doesNotThrow(() => validateCsvShape('"' + ',\n'.repeat(50_001) + '"'));
  assert.throws(() => validateCsvShape("x,".repeat(256)), /超出/u);
  // A failed worker releases the global slot for the next file.
  assert.ok((await convertDelimitedWorkbook("import", Buffer.from("a,b"))).bytes.length > 0);
});

test("source previews check original digest and refuse every save before touching disk", async (t) => {
  const { createHash } = await import("node:crypto");
  const input = await fixture("source.xlsx");
  t.after(() => input.cleanup());
  const bytes = await readFile(input.filePath);
  const expectedDigest = createHash("sha256").update(bytes).digest("hex");
  const sessions = createCataOfficeEditorFileSessions();
  const session = await sessions.open(input.filePath, { readOnly: true, expectedDigest });
  assert.equal((await sessions.load(session.id)).readOnly, true);
  await assert.rejects(sessions.save(session.id, { expectedRevision: 0, bytes }), { code: "READ_ONLY" });
  assert.equal((await readFile(input.filePath)).equals(bytes), true);
  await assert.rejects(sessions.open(input.filePath, { readOnly: true, expectedDigest: "0".repeat(64) }), /source_snapshot_integrity_failed/);
});

test("legacy formats share the Office reader while keeping original text and cached values", async (t) => {
  const { utils, write, read } = await import("xlsx");
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([["代码", "数值"], ["000001", 12]]), "来源");
  const sessions = createCataOfficeEditorFileSessions();
  for (const ext of ["tsv", "xls", "xlsm"]) {
    const input = await fixture(`source.${ext}`);
    t.after(() => input.cleanup());
    const bytes = ext === "tsv" ? Buffer.from("代码\t数值\n000001\t12") : write(workbook, { type: "buffer", bookType: ext === "xls" ? "biff8" : "xlsm" });
    await writeFile(input.filePath, bytes);
    const session = await sessions.open(input.filePath, { readOnly: true });
    const loaded = await sessions.load(session.id);
    const parsed = read(loaded.bytes, { type: "buffer" });
    assert.equal(parsed.Sheets[parsed.SheetNames[0]].A2.v, "000001");
    assert.equal(String(parsed.Sheets[parsed.SheetNames[0]].B2.v), "12");
    await assert.rejects(sessions.save(session.id, { expectedRevision: 0, bytes: loaded.bytes }), { code: "READ_ONLY" });
    assert.equal((await readFile(input.filePath)).equals(bytes), true);
    sessions.close(session.id);
  }
});
