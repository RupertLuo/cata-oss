// Local, bounded archive preparation. No model calls and no execution of contents.
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";
import yauzl from "yauzl";

const MAX_FILE = 48 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const gbk = new TextDecoder("gb18030", { fatal: true });
const dateLine = /^\d{4}(?:年|[-/])\d{1,2}(?:月|[-/])\d{1,2}日?\s+\d{1,2}:\d{2}(?::\d{2})?$/u;
const clean = (text) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, "");
const shorten = (text, length) => Array.from(text).slice(0, length).join("");

function decode(bytes) {
  try { return utf8.decode(bytes); } catch { return gbk.decode(bytes); }
}

export function describeWeChatText(text) {
  const lines = clean(text).replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split("\n");
  const messages = [];
  let current;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (line && dateLine.test(lines[index + 1]?.trim() ?? "")) {
      current = { sender: line.replace(/^[·•]\s*/u, ""), time: lines[++index].trim(), lines: [] };
      messages.push(current);
    } else if (current && line) current.lines.push(line);
  }
  const body = messages.length ? messages.flatMap((message) => message.lines) : lines.filter((line) => line.trim());
  const topic = body.map((line) => line.trim().replace(/^\[(?:链接|文本)\]\s*/u, ""))
    .find((line) => line && !/^\[(?:图片|视频|文件|语音|表情)\]/u.test(line));
  const title = shorten(topic ?? "微信聊天记录", 44);
  const preview = shorten(messages.length
    ? messages.slice(0, 3).map((message) => `${message.sender} · ${message.time}\n${message.lines.join("\n")}`).join("\n\n")
    : body.join("\n"), 800);
  return { title, preview, ...(messages.length ? { messageCount: messages.length, conversationDate: messages[0].time } : {}) };
}

function entryName(entry) {
  // WeChat exports have used both UTF-8 and unflagged GBK names.
  const name = ((entry.generalPurposeBitFlag & 0x800) ? utf8.decode(entry.fileName) : decode(entry.fileName)).normalize("NFC");
  const parts = name.replace(/\/$/u, "").split("/");
  if (!name || name.length > 1024 || parts.length > 16 || parts.some((part) => !part || part === "." || part === ".."
    || /[\\:\x00-\x1f\x7f]/u.test(part) || Buffer.byteLength(part) > 240)) throw new Error("归档包含不安全的文件路径");
  const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
  if (mode && mode !== 0x8000 && mode !== 0x4000) throw new Error("归档包含不支持的文件类型");
  if (entry.isEncrypted()) throw new Error("暂不支持加密的聊天归档");
  return name;
}

async function boundedBytes(file, limit) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("文件超出解压限制");
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error("文件在读取期间发生变化");
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}

export async function expandWeChatArchive(file, batchDirectory) {
  const zip = await yauzl.fromBufferPromise(await boundedBytes(file, MAX_FILE), { decodeStrings: false });
  let output;
  try {
    const files = [];
    const names = new Set();
    let count = 0;
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      if (++count > 256) throw new Error("归档文件过多，请减少所选消息");
      const name = entryName(entry);
      const key = name.replace(/\/$/u, "").toLowerCase();
      if (names.has(key)) throw new Error("归档包含重复文件名");
      names.add(key);
      if (name.endsWith("/") || name.startsWith("__MACOSX/") || path.posix.basename(name) === ".DS_Store") continue;
      total += entry.uncompressedSize;
      if (files.length >= 32 || entry.uncompressedSize > MAX_FILE || total > MAX_TOTAL) throw new Error("解压后文件过多或过大，请减少所选消息");
      files.push({ entry, name });
    }
    const transcript = files.find((file) => path.posix.basename(file.name) === "聊天记录.txt");
    if (!transcript) return null; // Ordinary ZIP attachments retain their original semantics.
    output = await mkdtemp(path.join(batchDirectory, ".expanded-"));
    for (const file of files) {
      const destination = path.join(output, file.name);
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const handle = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      let length = 0;
      let checksum = 0;
      try {
        const stream = await zip.openReadStreamPromise(file.entry);
        for await (const bytes of stream) {
          length += bytes.length;
          if (length > file.entry.uncompressedSize || length > MAX_FILE) throw new Error("解压数据超出限制");
          checksum = crc32(bytes, checksum);
          await handle.writeFile(bytes);
        }
        if (length !== file.entry.uncompressedSize || checksum !== file.entry.crc32) throw new Error("归档文件校验失败，请重新转发");
      } finally { await handle.close(); }
      file.path = destination;
      file.size = length;
    }
    const description = transcript.size <= MAX_TEXT
      ? describeWeChatText(decode(await boundedBytes(transcript.path, MAX_TEXT)))
      : { title: "微信聊天记录", preview: "记录较长，加入任务后可阅读全文。" };
    const label = description.title.replace(/[<>:"/\\|?*\x00-\x1f]/gu, "_").replace(/[.\s]+$/u, "") || "微信聊天记录";
    const date = description.conversationDate?.match(/\d+/gu)?.slice(0, 3).map((value) => value.padStart(2, "0")).join("-");
    const name = `${label}${date ? ` · ${date}` : ""}.txt`;
    const renamed = path.join(path.dirname(transcript.path), name);
    // Do not overwrite another attachment with a coinciding title.
    if (renamed !== transcript.path && !files.some((item) => item.path.toLowerCase() === renamed.toLowerCase())) {
      await rename(transcript.path, renamed);
      transcript.path = renamed;
    }
    return { ...description, files: [transcript, ...files.filter((item) => item !== transcript)].map(({ path: filePath, size }) => ({ path: filePath, name: path.basename(filePath), size })) };
  } catch (error) {
    if (output) await rm(output, { recursive: true, force: true });
    throw error;
  } finally { zip.close(); }
}
