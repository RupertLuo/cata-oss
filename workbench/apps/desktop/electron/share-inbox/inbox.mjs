// Boundary: Main-owned local file exchange. IDs select batches; callers never supply paths.
import { lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { expandWeChatArchive } from "./wechat-archive.mjs";

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const MAX_ITEM = 48 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

export function resolveShareInbox(home, configuration) {
  if (configuration?.version !== 1 || !/^Library\/Application Support\/CataShare\/(production|development-[a-f0-9]{20})$/u.test(configuration.relativeInboxPath ?? "")) {
    throw new Error("Invalid packaged share configuration.");
  }
  return path.join(home, configuration.relativeInboxPath);
}

async function ordinary(file, directory = false) {
  const info = await lstat(file);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) throw new Error("Share contains an unsupported file.");
  return info;
}

async function readJson(file, maxBytes) {
  await ordinary(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("Share metadata is too large.");
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new Error("Share metadata is too large.");
    return JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } finally { await handle.close(); }
}

export function createShareInbox({ root, inspectAttachmentPaths }) {
  const prepared = new Map();
  async function prepare() {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await ordinary(path.dirname(root), true);
    await ordinary(root, true);
    if (await realpath(root) !== path.resolve(root)) throw new Error("Share inbox must not contain symbolic links.");
  }
  async function readBatch(id) {
    if (!ID.test(id ?? "")) throw new Error("Invalid share batch.");
    await prepare();
    const directory = path.join(root, id);
    await ordinary(directory, true);
    const manifest = await readJson(path.join(directory, "manifest.json"), 64 * 1024);
    if (manifest.version !== 1 || manifest.id !== id || !Number.isFinite(Date.parse(manifest.createdAt))
      || !Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 32) throw new Error("Invalid share manifest.");
    let total = 0;
    const paths = [];
    const signatures = [];
    for (const [index, file] of manifest.files.entries()) {
      if (typeof file.name !== "string" || !file.name || file.name === "." || file.name === ".."
        || /[\x00-\x1f/\\:]/u.test(file.name) || file.relativePath !== `${index}/${file.name}`
        || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_ITEM) throw new Error("Invalid shared file.");
      await ordinary(path.join(directory, String(index)), true);
      const candidate = path.join(directory, file.relativePath);
      const info = await ordinary(candidate);
      if (info.size !== file.size || await realpath(candidate) !== candidate) throw new Error("Shared file changed.");
      total += info.size;
      if (total > MAX_TOTAL) throw new Error("Shared files exceed 256 MiB.");
      paths.push(candidate);
      signatures.push(`${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
    }
    return { id, createdAt: manifest.createdAt, files: manifest.files, paths, signature: JSON.stringify([manifest, signatures]) };
  }
  async function present(batch) {
    const cached = prepared.get(batch.id);
    if (cached?.signature === batch.signature) return cached.promise;
    const promise = (async () => {
      const original = { title: batch.files.map((file) => file.name).join("、"), files: batch.files, paths: batch.paths };
      // WeChat delivers one ZIP per merged forward. Other shares remain ordinary files.
      if (batch.paths.length !== 1 || path.extname(batch.paths[0]).toLowerCase() !== ".zip") return original;
      try {
        const archive = await expandWeChatArchive(batch.paths[0], path.join(root, batch.id));
        if (!archive) return original;
        return { ...archive, expanded: true, paths: archive.files.map((file) => file.path) };
      } catch {
        return { ...original, warning: "暂时无法自动解压，可以将原始压缩包加入任务。" };
      }
    })();
    prepared.set(batch.id, { signature: batch.signature, promise });
    if (prepared.size > 100) prepared.delete(prepared.keys().next().value);
    return promise;
  }
  return {
    async list() {
      await prepare();
      const entries = await readdir(root, { withFileTypes: true });
      const candidates = [];
      for (const entry of entries.filter((item) => ID.test(item.name) && item.isDirectory())) {
        const info = await ordinary(path.join(root, entry.name), true);
        candidates.push({ name: entry.name, receivedAt: info.birthtimeMs });
      }
      const items = [];
      // UUID lexical order is random. Always admit the newest shares to the
      // bounded UI; older original files remain available through Reveal.
      for (const entry of candidates.sort((a, b) => b.receivedAt - a.receivedAt).slice(0, 100)) {
        try {
          const batch = await readBatch(entry.name);
          const presentation = await present(batch);
          let imported = false;
          try { await ordinary(path.join(root, entry.name, "imported.json")); imported = true; }
          catch (error) { if (error.code !== "ENOENT") throw error; }
          const { paths: _paths, files, ...details } = presentation;
          items.push({ id: batch.id, createdAt: batch.createdAt, ...details, files: files.map(({ name, size }) => ({ name, size })), imported });
        } catch {
          // A corrupt batch remains on disk and visible as an error; it must
          // neither block later shares nor be silently erased.
          items.push({ id: entry.name, files: [], imported: false, error: "这批文件无法读取，请重新转发。" });
        }
      }
      return items.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    },
    async attachments(id) {
      const batch = await readBatch(id);
      const presentation = await present(batch);
      for (const [index, file] of presentation.paths.entries()) {
        const info = await ordinary(file);
        if (await realpath(file) !== file || info.size !== presentation.files[index].size) throw new Error("文件已改变，请重新转发。");
      }
      const attachments = await inspectAttachmentPaths(presentation.paths);
      if (!Array.isArray(attachments) || attachments.length !== presentation.paths.length || attachments.some((item) => !item?.path || item.code)) throw new Error("无法添加附件，请减少所选消息后重试。");
      return attachments;
    },
    async acknowledge(id) {
      await readBatch(id);
      await writeFile(path.join(root, id, "imported.json"), JSON.stringify({ importedAt: new Date().toISOString() }), { flag: "wx", mode: 0o600 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    },
    prepare,
  };
}
