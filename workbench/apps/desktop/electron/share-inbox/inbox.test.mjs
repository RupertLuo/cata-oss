// Core regression: real temporary files owned by this fixture; no customer data
// or native host. Proves bounded receipt/retry/path isolation, not macOS registration.
// Run: node --test apps/desktop/electron/share-inbox/inbox.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createShareInbox, resolveShareInbox } from "./inbox.mjs";

const id = "11111111-1111-1111-1111-111111111111";
async function fixture(t, inspectAttachmentPaths = async (paths) => paths.map((file) => ({ path: file, name: path.basename(file), kind: "file" }))) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cata-share-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, id, "0"), { recursive: true });
  const file = path.join(root, id, "0/聊天记录.zip");
  await writeFile(file, "zip");
  const manifest = { version: 1, id, createdAt: "2026-09-23T00:00:00Z", files: [{ name: "聊天记录.zip", relativePath: "0/聊天记录.zip", size: 3 }] };
  const save = () => writeFile(path.join(root, id, "manifest.json"), JSON.stringify(manifest));
  await save();
  return { root, file, manifest, save, inbox: createShareInbox({ root, inspectAttachmentPaths }) };
}

test("only complete batches appear and acknowledgements retain files for retry after restart", async (t) => {
  const { root, file, inbox } = await fixture(t);
  await mkdir(path.join(root, `${id}.partial`));
  assert.equal((await inbox.list()).length, 1);
  assert.equal((await inbox.list())[0].imported, false);
  assert.equal((await inbox.attachments(id))[0].path, file);
  await inbox.acknowledge(id);
  await inbox.acknowledge(id);
  assert.equal((await inbox.list())[0].imported, true);
  assert.equal(await readFile(file, "utf8"), "zip");
  assert.equal((await inbox.attachments(id)).length, 1);
});

test("rejects path traversal, size changes and unsupported metadata without admitting files", async (t) => {
  let calls = 0;
  const { inbox, manifest, save, file } = await fixture(t, async () => { calls++; return []; });
  await assert.rejects(inbox.attachments("../outside"));
  manifest.files[0].relativePath = "../outside";
  await save();
  await assert.rejects(inbox.attachments(id));
  manifest.files[0].relativePath = "0/聊天记录.zip";
  await save();
  await writeFile(file, "changed");
  await assert.rejects(inbox.attachments(id));
  assert.equal(calls, 0);
  assert.match((await inbox.list())[0].error, /无法读取/u);
});

test("rejects a symlinked attachment and parent directory", async (t) => {
  const { root, file, inbox } = await fixture(t);
  const outside = path.join(root, "outside");
  await writeFile(outside, "zip");
  await rm(file);
  await symlink(outside, file);
  await assert.rejects(inbox.attachments(id));
  await rm(path.join(root, id, "0"), { recursive: true });
  await mkdir(path.join(root, "elsewhere"));
  await symlink(path.join(root, "elsewhere"), path.join(root, id, "0"), "junction");
  await assert.rejects(inbox.attachments(id));
});

test("failed attachment admission leaves the share pending", async (t) => {
  const { inbox } = await fixture(t, async () => ({ code: "attachment_size_limit_exceeded" }));
  await assert.rejects(inbox.attachments(id));
  assert.equal((await inbox.list())[0].imported, false);
});

test("configuration confines exchange files and keeps development out of production", () => {
  const home = path.resolve("fixture-home");
  const production = resolveShareInbox(home, { version: 1, relativeInboxPath: "Library/Application Support/CataShare/production" });
  const development = resolveShareInbox(home, { version: 1, relativeInboxPath: "Library/Application Support/CataShare/development-0123456789abcdef0123" });
  assert.notEqual(production, development);
  for (const relativeInboxPath of ["../.codex", "/tmp/shared", "Library/Application Support/CataShare/production/../outside"]) {
    assert.throws(() => resolveShareInbox(home, { version: 1, relativeInboxPath }));
  }
});
