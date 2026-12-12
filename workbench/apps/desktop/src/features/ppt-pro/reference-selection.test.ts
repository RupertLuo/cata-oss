// Boundary: preserves creation/revision feedback differences when sharing reference import policy.

import { describe, expect, it, vi } from "vitest";

import type { PptProFile } from "../../local-backend/ppt-pro/contracts";
import { importPptProReferenceDrop } from "./reference-selection";

describe("PPT Pro reference drop feedback", () => {
  it("passes CSV/TSV reference files through the same import owner", async () => {
    const files = [new File(["metric,value\nPeerProfit,\n"], "facts.csv"), new File(["metric\tvalue\nMargin\t0.12\n"], "假设.tsv")];
    const selected: PptProFile[] = files.map((file, index) => ({ id: `file-${index}`, name: file.name, sha256: "a", sizeBytes: file.size }));
    const importReferences = vi.fn(async () => selected);
    const result = await importPptProReferenceDrop(files, importReferences, "create");
    expect(result).toEqual({ files: selected, message: null });
    expect(importReferences).toHaveBeenCalledWith(files);
  });
  it("rejects an empty creation drop before import while preserving the revision callback", async () => {
    const importReferences = vi.fn(async () => []);
    const create = await importPptProReferenceDrop(
      [],
      importReferences,
      "create",
    );
    expect(create.files).toBeNull();
    expect(create.message).toContain("聊天文字和链接无法作为参考资料");
    expect(importReferences).not.toHaveBeenCalled();

    const revision = await importPptProReferenceDrop(
      [],
      importReferences,
      "reviseExisting",
    );
    expect(revision).toEqual({ files: [], message: null });
    expect(importReferences).toHaveBeenCalledWith([]);
  });

  it("keeps creation partial-import feedback without introducing a revision error", async () => {
    const files = [new File(["a"], "one.pdf"), new File(["b"], "two.pdf")];
    const selected: PptProFile[] = [
      { id: "one", name: "one.pdf", sha256: "a", sizeBytes: 1 },
    ];
    const importReferences = vi.fn(async () => selected);
    const create = await importPptProReferenceDrop(
      files,
      importReferences,
      "create",
    );
    expect(create.files).toBe(selected);
    expect(create.message).toBe(
      "已添加 1 个文件，另有 1 个文件格式不受支持或无法读取。",
    );

    const revision = await importPptProReferenceDrop(
      files,
      importReferences,
      "reviseExisting",
    );
    expect(revision).toEqual({ files: selected, message: null });
  });
});
