// Real ZIP fixtures verify extraction, legacy filenames and hostile archive rejection.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { describeWeChatText, expandWeChatArchive } from "./wechat-archive.mjs";
import { createShareInbox } from "./inbox.mjs";

export function zipFixture(items) {
  let offset = 0;
  const local = [], central = [];
  for (const item of items) {
    const name = Buffer.isBuffer(item.name) ? item.name : Buffer.from(item.name);
    const bytes = Buffer.from(item.content ?? "");
    const compressed = deflateRawSync(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(item.flags ?? (Buffer.isBuffer(item.name) ? 0 : 2048), 6);
    header.writeUInt16LE(8, 8); header.writeUInt32LE(item.crc ?? crc32(bytes), 14);
    header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(item.size ?? bytes.length, 22); header.writeUInt16LE(name.length, 26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50); index.writeUInt16LE(0x0314, 4);
    header.copy(index, 6, 4, 28); index.writeUInt32LE(((item.mode ?? 0x81a4) << 16) >>> 0, 38); index.writeUInt32LE(offset, 42);
    local.push(header, name, compressed); central.push(index, name);
    offset += header.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
const text = "·小林\n2026年9月23日 08:44\n[链接] 项目预算讨论\n\n·小陈\n2026年9月23日 08:45\n周五确认。";
async function fixture(t, items) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "wechat-archive-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "Zip archive.zip");
  await writeFile(file, zipFixture(items));
  return { root, file };
}

test("extracts readable transcript and media, names from actual text and retains original ZIP", async (t) => {
  const { root, file } = await fixture(t, [{ name: "聊天记录.txt", content: text }, { name: "images/photo.jpg", content: "image-bytes" }]);
  const result = await expandWeChatArchive(file, root);
  assert.equal(result.title, "项目预算讨论");
  assert.equal(result.messageCount, 2);
  assert.match(result.preview, /小陈/u);
  assert.equal(result.files[0].name, "项目预算讨论 · 2026-09-23.txt");
  assert.equal(await readFile(result.files[0].path, "utf8"), text);
  assert.equal(await readFile(result.files[1].path, "utf8"), "image-bytes");
  assert.ok((await readFile(file)).length);
});

test("supports unflagged GBK transcript filenames in nested folders", async (t) => {
  const name = Buffer.concat([Buffer.from("export/"), Buffer.from("c1c4ccecbcc7c2bc", "hex"), Buffer.from(".txt")]);
  const { root, file } = await fixture(t, [{ name, content: text }]);
  assert.equal((await expandWeChatArchive(file, root)).messageCount, 2);
});

test("leaves an ordinary ZIP unopened when it is not a WeChat transcript", async (t) => {
  const { root, file } = await fixture(t, [{ name: "invoice.txt", content: "invoice" }]);
  assert.equal(await expandWeChatArchive(file, root), null);
  assert.deepEqual(await readdir(root), ["Zip archive.zip"]);
});

test("rejects traversal, absolute paths, symlinks, duplicates and oversized output", async (t) => {
  for (const extra of [
    { name: "../escape", content: "x" }, { name: "/absolute", content: "x" },
    { name: "link", mode: 0xa1ff, content: "target" },
    { name: "聊天记录.txt", content: "duplicate" },
    { name: "bomb", size: 49 * 1024 * 1024 },
  ]) {
    const { root, file } = await fixture(t, [{ name: "聊天记录.txt", content: text }, extra]);
    await assert.rejects(expandWeChatArchive(file, root));
    assert.deepEqual(await readdir(root), ["Zip archive.zip"]);
  }
});

test("cleans only generated output on CRC failure and never admits partial extraction", async (t) => {
  const { root, file } = await fixture(t, [{ name: "聊天记录.txt", content: text }, { name: "photo.png", content: "bad", crc: 123 }]);
  await assert.rejects(expandWeChatArchive(file, root), /校验失败/u);
  assert.deepEqual(await readdir(root), ["Zip archive.zip"]);
});

test("does not invent a group title for image-only messages", () => {
  const result = describeWeChatText("·小林\n2026年9月23日 08:44\n[图片]");
  assert.equal(result.title, "微信聊天记录");
  assert.equal(result.messageCount, 1);
});

test("inbox previews and imports extracted files consistently, retries reuse output and tampering is rejected", async (t) => {
  const { root, file } = await fixture(t, [{ name: "聊天记录.txt", content: text }]);
  const id = "11111111-1111-1111-1111-111111111111";
  await mkdir(path.join(root, id, "0"), { recursive: true });
  const original = path.join(root, id, "0/Zip archive.zip");
  await rename(file, original);
  await writeFile(path.join(root, id, "manifest.json"), JSON.stringify({ version: 1, id, createdAt: "2026-09-23T00:00:00Z", files: [{ name: "Zip archive.zip", relativePath: "0/Zip archive.zip", size: (await readFile(original)).length }] }));
  let inspections = 0;
  const inbox = createShareInbox({ root, inspectAttachmentPaths: async (paths) => { inspections++; return paths.map((file) => ({ path: file, name: path.basename(file), kind: "file" })); } });
  const batch = (await inbox.list())[0];
  assert.equal(batch.expanded, true);
  assert.equal(batch.title, "项目预算讨论");
  assert.equal(JSON.stringify(batch).includes(root), false);
  const attachments = await inbox.attachments(id);
  assert.equal(attachments[0].name, batch.files[0].name);
  assert.match(attachments[0].name, /\.txt$/u);
  assert.deepEqual(await inbox.attachments(id), attachments);
  await inbox.acknowledge(id);
  assert.equal((await inbox.list())[0].imported, true);
  await rm(attachments[0].path);
  await symlink(original, attachments[0].path);
  await assert.rejects(inbox.attachments(id));
  assert.equal(inspections, 2);
});
