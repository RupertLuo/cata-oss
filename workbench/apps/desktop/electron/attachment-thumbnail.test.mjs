import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { createAttachmentThumbnailReader } from "./attachment-thumbnail.mjs";

const filesystemRoot = path.parse(process.cwd()).root;
const imagePath = (name) => path.join(filesystemRoot, "images", name);
const canonicalPath = (name) => path.join(filesystemRoot, "canonical", name);

function metadata({ file = true, mtimeMs = 10, size = 1_024, symlink = false } = {}) {
  return {
    isFile: () => file,
    isSymbolicLink: () => symlink,
    mtimeMs,
    size,
  };
}

function createHarness(overrides = {}) {
  const calls = [];
  const state = {
    metadata: metadata(),
    ...overrides,
  };
  const reader = createAttachmentThumbnailReader({
    createThumbnail: async (filePath, requestedSize) => {
      calls.push({ filePath, requestedSize });
      return {
        height: 288,
        previewUrl: "data:image/png;base64,dGh1bWI=",
        width: 512,
      };
    },
    lstat: async () => state.metadata,
    maxEntries: state.maxEntries ?? 64,
    realpath: async (filePath) => canonicalPath(path.basename(filePath)),
  });
  return { calls, reader, state };
}

describe("createAttachmentThumbnailReader", () => {
  it("rejects paths outside the regular local image boundary", async () => {
    const relative = createHarness();
    await assert.rejects(relative.reader("chart.png"), /absolute/);

    const symlink = createHarness({ metadata: metadata({ symlink: true }) });
    await assert.rejects(symlink.reader(imagePath("chart.png")), /symlink/);

    const directory = createHarness({ metadata: metadata({ file: false }) });
    await assert.rejects(directory.reader(imagePath("chart.png")), /regular file/);

    const nonImage = createHarness();
    await assert.rejects(nonImage.reader(imagePath("notes.txt")), /image/);
  });

  it("requests a bounded native thumbnail and returns canonical metadata", async () => {
    const { calls, reader } = createHarness();

    const result = await reader(imagePath("chart.png"));

    assert.deepEqual(calls, [{
      filePath: canonicalPath("chart.png"),
      requestedSize: { height: 512, width: 512 },
    }]);
    assert.deepEqual(result, {
      height: 288,
      modifiedAtMs: 10,
      name: "chart.png",
      path: canonicalPath("chart.png"),
      previewUrl: "data:image/png;base64,dGh1bWI=",
      width: 512,
    });
  });

  it("reuses unchanged thumbnails and invalidates when file metadata changes", async () => {
    const { calls, reader, state } = createHarness();

    await reader(imagePath("chart.png"));
    await reader(imagePath("chart.png"));
    assert.equal(calls.length, 1);

    state.metadata = metadata({ mtimeMs: 11, size: 2_048 });
    await reader(imagePath("chart.png"));
    assert.equal(calls.length, 2);
  });

  it("evicts the least recently used canonical image", async () => {
    const { calls, reader } = createHarness({ maxEntries: 2 });

    await reader(imagePath("one.png"));
    await reader(imagePath("two.png"));
    await reader(imagePath("one.png"));
    await reader(imagePath("three.png"));
    await reader(imagePath("two.png"));

    assert.deepEqual(calls.map((call) => call.filePath), [
      canonicalPath("one.png"),
      canonicalPath("two.png"),
      canonicalPath("three.png"),
      canonicalPath("two.png"),
    ]);
  });

  it("does not retain failed thumbnail generation", async () => {
    let calls = 0;
    const reader = createAttachmentThumbnailReader({
      createThumbnail: async () => {
        calls += 1;
        if (calls === 1) throw new Error("decode failed");
        return { height: 10, previewUrl: "data:image/png;base64,b2s=", width: 10 };
      },
      lstat: async () => metadata(),
      realpath: async () => canonicalPath("chart.png"),
    });

    await assert.rejects(reader(imagePath("chart.png")), /decode failed/);
    await reader(imagePath("chart.png"));
    assert.equal(calls, 2);
  });
});
