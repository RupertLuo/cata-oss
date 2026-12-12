// Core regression: shared drop/paste extraction; synthetic transfer owned by each test.
// Run: pnpm --dir apps/desktop exec vitest run src/platform/file-transfer.test.ts
// Does not prove native OS clipboard integration.
import { describe, expect, it } from "vitest";
import { hasFileTransfer, transferredFiles } from "./file-transfer";

describe("file transfer", () => {
  it("imports a selection once when files and items both expose it", () => {
    const file = new File(["archive"], "资料.zip");
    const transfer = { files: [file], items: [{ kind: "file", getAsFile: () => file }] };
    expect(hasFileTransfer(transfer)).toBe(true);
    expect(transferredFiles(transfer)).toEqual([file]);
  });

  it("preserves same-named files and empty files without filtering on type or size", () => {
    const files = [new File([], "data"), new File(["another directory"], "data")];
    const transfer = { files, items: files.map((file) => ({ kind: "file", getAsFile: () => file })) };
    expect(transferredFiles(transfer)).toEqual(files);
  });

  it("uses a fuller items selection even when files is nonempty", () => {
    const files = [new File(["zip"], "资料.zip"), new File(["pdf"], "report.pdf")];
    expect(transferredFiles({
      files: [files[0]], items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
    })).toEqual(files);
  });

  it("keeps available files when additional items cannot be materialized", () => {
    const file = new File(["zip"], "资料.zip");
    expect(transferredFiles({ files: [file], items: [
      { kind: "file", getAsFile: () => null }, { kind: "file", getAsFile: () => null },
    ] })).toEqual([file]);
  });
});
