// Core regression: typed file ingress/release, allowed formats, concurrent/byte admission and staging.
// Fixture owner: this file creates per-case dialog/stat/Backend mocks and controlled upload promises;
// the staging case owns a real temporary root and observes removal after import; pathless ingress
// is covered end-to-end in preload-file-import.test.mjs.
// Trigger: PPT host ingress, admitted formats, staging, upload budgets or these fixtures change.
// Minimum entry: node --test apps/desktop/electron/ppt-pro-file-import.test.mjs
// Does not prove native file picking, Backend parsing/authorization or process-memory consumption.

import assert from "node:assert/strict";
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createPptProFileImportHandlers } from "./ppt-pro-file-import.mjs";

const resource = {
  id: `file-${"a".repeat(64)}`,
  name: "brief.pdf",
  sha256: "b".repeat(64),
  sizeBytes: 8,
};

function harness(overrides = {}) {
  const requests = [];
  return {
    requests,
    handlers: createPptProFileImportHandlers({
      canonicalize: async (value) => value,
      cleanupStaleFiles: async () => {},
      createRequestId: () => "request-1",
      requestLocalBackend: async (request) => {
        requests.push(request);
        return request.method === "DELETE"
          ? { status: 204, body: null }
          : {
              status: 201,
              body: Buffer.from(JSON.stringify(resource)).toString("base64"),
            };
      },
      showOpenDialog: async () => ({
        canceled: false,
        filePaths: ["/tmp/brief.pdf"],
      }),
      stageLocalFile: async (file) => ({
        root: null,
        path: file.canonical,
        sha256: "c".repeat(64),
      }),
      statFile: async () => ({
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 8,
      }),
      ...overrides,
    }),
  };
}

test("imports an authorized host path without putting file bytes in JSONL", async () => {
  const { handlers, requests } = harness();
  const result = await handlers.pickFiles({ kind: "reference" });

  assert.deepEqual(result, [resource]);
  assert.equal(Object.hasOwn(result[0], "path"), false);
  assert.equal(requests[0].path, "/v1/ppt-pro/files/import-host-path");
  assert.deepEqual(
    JSON.parse(Buffer.from(requests[0].body, "base64").toString()),
    {
      name: "brief.pdf",
      path: "/tmp/brief.pdf",
      sha256: "c".repeat(64),
      sizeBytes: 8,
    },
  );
});

test("reference picker and ingress accept CSV/TSV, HTML, Markdown and ZIP context files", async () => {
  let dialogOptions;
  const { handlers, requests } = harness({
    showOpenDialog: async (options) => {
      dialogOptions = options;
      return { canceled: true, filePaths: [] };
    },
  });

  await handlers.pickFiles({ kind: "reference" });
  assert.ok(dialogOptions.filters[0].extensions.includes("html"));
  assert.ok(dialogOptions.filters[0].extensions.includes("htm"));
  assert.ok(dialogOptions.filters[0].extensions.includes("md"));
  assert.ok(dialogOptions.filters[0].extensions.includes("zip"));
  assert.ok(dialogOptions.filters[0].extensions.includes("csv"));
  assert.ok(dialogOptions.filters[0].extensions.includes("tsv"));

  for (const name of [
    "research.html",
    "notes.md",
    "evidence.zip",
    "facts.csv",
    "假设.tsv",
  ]) {
    await handlers.importLocalFile({
      kind: "reference",
      filePath: `/tmp/${name}`,
    });
  }
  assert.equal(requests.length, 5);
});

test("rejects source files that are not PPTX before touching Local Backend", async () => {
  const { handlers, requests } = harness();
  await assert.rejects(() =>
    handlers.importLocalFile({
      kind: "source",
      filePath: "/tmp/brief.pdf",
    }),
  );
  assert.equal(requests.length, 0);
});

test("source picker exposes only the PPTX extension", async () => {
  let dialogOptions;
  const { handlers } = harness({
    showOpenDialog: async (options) => {
      dialogOptions = options;
      return { canceled: true, filePaths: [] };
    },
  });

  await handlers.pickFiles({ kind: "source" });

  assert.deepEqual(dialogOptions.filters, [
    {
      name: "PowerPoint 原稿",
      extensions: ["pptx"],
    },
  ]);
  assert.deepEqual(dialogOptions.properties, ["openFile"]);
});

test("releases only a typed opaque ID", async () => {
  const { handlers, requests } = harness();
  await handlers.releaseFile({ fileId: resource.id });
  assert.equal(requests[0].method, "DELETE");
  assert.equal(requests[0].path, `/v1/ppt-pro/files/${resource.id}`);
  await assert.rejects(() =>
    handlers.releaseFile({ fileId: "/tmp/brief.pdf" }),
  );
});

// Upload-budget group (core): case-owned deferred uploads prove slot and declared-byte admission,
// with release on failure. This does not allocate 100 MiB buffers or measure RSS; trigger is as above.
// Narrow entry: add --test-name-pattern='^native multi-select (uploads at most three files concurrently|serializes 100 MiB files by byte budget)$'
// before the file in the Node command above (320's exact-name syntax).
test("native multi-select uploads at most three files concurrently", async () => {
  let active = 0;
  let peak = 0;
  let started = 0;
  const paths = Array.from(
    { length: 9 },
    (_, index) => `/tmp/brief-${index}.pdf`,
  );
  const uploads = paths.map(() => Promise.withResolvers());
  const { handlers } = harness({
    showOpenDialog: async () => ({ canceled: false, filePaths: paths }),
    requestLocalBackend: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await uploads[started++].promise;
      active -= 1;
      return {
        status: 201,
        body: Buffer.from(JSON.stringify(resource)).toString("base64"),
      };
    },
  });

  const pending = handlers.pickFiles({ kind: "reference" });
  let result;
  try {
    for (let offset = 0; offset < paths.length; offset += 3) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(started, offset + 3);
      assert.equal(active, 3);
      for (const upload of uploads.slice(offset, offset + 3)) upload.resolve();
    }
  } finally {
    for (const upload of uploads) upload.resolve();
    result = await pending;
  }
  assert.equal(result.length, paths.length);
  assert.equal(peak, 3);
});

test("native multi-select serializes 100 MiB files by byte budget", async () => {
  let active = 0;
  let peak = 0;
  let started = 0;
  const paths = Array.from(
    { length: 3 },
    (_, index) => `/tmp/large-${index}.pdf`,
  );
  const uploads = paths.map(() => Promise.withResolvers());
  const { handlers } = harness({
    showOpenDialog: async () => ({ canceled: false, filePaths: paths }),
    statFile: async () => ({
      isFile: () => true,
      isSymbolicLink: () => false,
      size: 100 * 1024 * 1024,
    }),
    requestLocalBackend: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await uploads[started++].promise;
      active -= 1;
      return {
        status: 201,
        body: Buffer.from(JSON.stringify(resource)).toString("base64"),
      };
    },
  });

  const pending = handlers.pickFiles({ kind: "reference" });
  let result;
  try {
    for (let index = 0; index < paths.length; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(started, index + 1);
      assert.equal(active, 1);
      uploads[index].resolve();
    }
  } finally {
    for (const upload of uploads) upload.resolve();
    result = await pending;
  }
  assert.equal(result.length, 3);
  assert.equal(peak, 1);
});

test("reference ingress rejects BMP and GIF consistently before Local Backend", async () => {
  const { handlers, requests } = harness();
  await assert.rejects(() =>
    handlers.importLocalFile({
      kind: "reference",
      filePath: "/tmp/legacy.bmp",
    }),
  );
  await assert.rejects(() =>
    handlers.importLocalFile({
      kind: "reference",
      filePath: "/tmp/animated.gif",
    }),
  );
  assert.equal(requests.length, 0);
});

test("streams an imported host file to backend staging and removes only the staging copy", async (t) => {
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-ppt-import-test-"),
  );
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  let stagedPath = "";
  const sourcePath = path.join(tempRoot, "brief.pdf");
  await writeFile(sourcePath, "evidence");
  const { handlers } = harness({
    tempRoot,
    statFile: lstat,
    canonicalize: realpath,
    stageLocalFile: undefined,
    requestLocalBackend: async (request) => {
      const descriptor = JSON.parse(
        Buffer.from(request.body, "base64").toString(),
      );
      stagedPath = descriptor.path;
      assert.equal(await readFile(stagedPath, "utf8"), "evidence");
      return {
        status: 201,
        body: Buffer.from(JSON.stringify(resource)).toString("base64"),
      };
    },
  });

  assert.deepEqual(
    await handlers.importLocalFile({
      kind: "reference",
      filePath: sourcePath,
    }),
    resource,
  );
  await assert.rejects(() => readFile(stagedPath), /ENOENT/u);
  assert.equal(await readFile(sourcePath, "utf8"), "evidence");
});
