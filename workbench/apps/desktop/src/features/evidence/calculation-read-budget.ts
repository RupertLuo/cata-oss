// Calculation-only limits. Ordinary read-only previews and Office editing are unchanged.
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const failure = () =>
  new Error(
    "来源工作簿超出计算解析预算，或使用暂不支持的 ZIP 结构；未使用部分数据计算。",
  );

/** Opens a bounded package; only requested parts are inflated and every part is cached once. */
export async function openCalculationWorkbookPackage(
  bytes: Uint8Array,
  signal?: AbortSignal,
) {
  const current = () => {
    if (signal?.aborted) throw new Error("计算来源读取已取消。");
  };
  current();
  if (bytes.byteLength > 32 * 1024 * 1024 || bytes.length < 22) throw failure();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (p: number) => {
    if (p < 0 || p + 2 > bytes.length) throw failure();
    return view.getUint16(p, true);
  };
  const u32 = (p: number) => {
    if (p < 0 || p + 4 > bytes.length) throw failure();
    return view.getUint32(p, true);
  };
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557) && u32(end) !== 0x06054b50)
    end--;
  if (
    end < 0 ||
    u32(end) !== 0x06054b50 ||
    end + 22 + u16(end + 20) !== bytes.length ||
    u16(end + 4) ||
    u16(end + 6)
  )
    throw failure();
  const count = u16(end + 10),
    directory = u32(end + 16),
    directorySize = u32(end + 12);
  if (
    count < 1 ||
    count > 512 ||
    count !== u16(end + 8) ||
    directory + directorySize !== end
  )
    throw failure();
  const extra = (offset: number, size: number) => {
    const limit = offset + size;
    while (offset < limit) {
      if (offset + 4 > limit || u16(offset) === 1) throw failure();
      const length = u16(offset + 2);
      offset += 4 + length;
      if (offset > limit) throw failure();
    }
  };
  const entries: {
    start: number;
    end: number;
    expanded: number;
    method: number;
    xml: boolean;
    name: string;
  }[] = [];
  const names = new Set<string>();
  let cursor = directory,
    declared = 0,
    worksheets = 0;
  for (let index = 0; index < count; index++) {
    if (u32(cursor) !== 0x02014b50) throw failure();
    const flags = u16(cursor + 8),
      method = u16(cursor + 10),
      compressed = u32(cursor + 20),
      expanded = u32(cursor + 24);
    const nameLength = u16(cursor + 28),
      extraLength = u16(cursor + 30),
      commentLength = u16(cursor + 32),
      local = u32(cursor + 42);
    // Reject encryption, data descriptors, ZIP64 and multi-disk/unknown modes. No guessed layouts.
    if (
      (flags & ~0x800) !== 0 ||
      ![0, 8].includes(method) ||
      u16(cursor + 34) ||
      expanded > MAX_ENTRY_BYTES ||
      local >= directory
    )
      throw failure();
    declared += expanded;
    if (
      declared > MAX_EXPANDED_BYTES ||
      cursor + 46 + nameLength + extraLength + commentLength > end
    )
      throw failure();
    const name = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLength),
    );
    if (!name || names.has(name)) throw failure();
    names.add(name);
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name) && ++worksheets > 8)
      throw failure();
    extra(cursor + 46 + nameLength, extraLength);
    if (
      u32(local) !== 0x04034b50 ||
      u16(local + 6) !== flags ||
      u16(local + 8) !== method ||
      u32(local + 14) !== u32(cursor + 16) ||
      u32(local + 18) !== compressed ||
      u32(local + 22) !== expanded ||
      u16(local + 26) !== nameLength
    )
      throw failure();
    const localExtra = u16(local + 28),
      start = local + 30 + nameLength + localExtra;
    if (
      start + compressed > directory ||
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(local + 30, local + 30 + nameLength),
      ) !== name
    )
      throw failure();
    extra(local + 30 + nameLength, localExtra);
    if (
      entries.some(
        (entry) => local < entry.end && start + compressed > entry.start,
      )
    )
      throw failure();
    entries.push({
      start,
      end: start + compressed,
      expanded,
      method,
      xml: /\.xml$/i.test(name),
      name,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor !== end) throw failure();
  let actualTotal = 0;
  let cells = 0;
  const deadline = performance.now() + 5000;
  const cached = new Map<string, Uint8Array>();
  const stats = { inflatedParts: [] as string[], expandedBytes: 0 };
  const readEntry = async (
    entry: (typeof entries)[number],
  ): Promise<Uint8Array> => {
    current();
    if (performance.now() > deadline) throw failure();
    const decoder = new TextDecoder();
    let tail = "";
    const inspectXml = (chunk: Uint8Array, final = false) => {
      if (!entry.xml) return;
      const text = tail + decoder.decode(chunk, { stream: !final });
      const boundary = final ? text.length : text.lastIndexOf("<");
      if (boundary < 0) {
        tail = text.slice(-256);
        return;
      }
      const complete = text.slice(0, boundary);
      cells += (complete.match(/<(?:[A-Za-z_][\w.-]*:)?c[\s/>]/g) ?? []).length;
      if (cells > 100000) throw failure();
      tail = text.slice(boundary);
      if (tail.length > MAX_ENTRY_BYTES) throw failure();
    };
    if (entry.method === 0) {
      if (entry.end - entry.start !== entry.expanded) throw failure();
      actualTotal += entry.expanded;
      const output = bytes.subarray(entry.start, entry.end);
      inspectXml(output, true);
      return output;
    }
    if (typeof DecompressionStream === "undefined")
      throw new Error("当前环境不支持受限工作簿解压核对。");
    const stream = new Blob([bytes.slice(entry.start, entry.end)])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    const abort = () => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    const output = new Uint8Array(entry.expanded);
    let expanded = 0,
      timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            void reader.cancel().catch(() => {});
            reject(failure());
          },
          Math.max(1, deadline - performance.now()),
        );
      });
      while (true) {
        current();
        const chunk = await Promise.race([reader.read(), timeout]);
        current();
        if (chunk.done) break;
        expanded += chunk.value.byteLength;
        actualTotal += chunk.value.byteLength;
        if (
          expanded > entry.expanded ||
          expanded > MAX_ENTRY_BYTES ||
          actualTotal > MAX_EXPANDED_BYTES ||
          performance.now() > deadline
        ) {
          await reader.cancel();
          throw failure();
        }
        output.set(chunk.value, expanded - chunk.value.byteLength);
        inspectXml(chunk.value);
      }
      inspectXml(new Uint8Array(), true);
      if (expanded !== entry.expanded) throw failure();
      return output;
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reader.releaseLock();
    }
  };
  return {
    names: [...names],
    stats,
    async read(name: string): Promise<Uint8Array> {
      current();
      const existing = cached.get(name);
      if (existing) return existing;
      const entry = entries.find((entry) => entry.name === name);
      if (!entry) throw new Error("工作簿所需的原始部件不存在。");
      const output = await readEntry(entry);
      cached.set(name, output);
      stats.inflatedParts.push(name);
      stats.expandedBytes = actualTotal;
      return output;
    },
  };
}

/** Full-package audit retained for direct budget tests; calculation uses lazy selected-part reads. */
export async function verifyCalculationWorkbookBudget(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const archive = await openCalculationWorkbookPackage(bytes, signal);
  for (const name of archive.names) await archive.read(name);
}

export function verifyCalculationDelimitedBudget(
  text: string,
  delimiter: string,
  maxRow: number,
) {
  if (text.length > 4 * 1024 * 1024)
    throw new Error("分隔文本超过 4 MiB 计算解析预算。");
  // SheetJS honors this directive over FS; refusing it prevents two different delimiter rules.
  if (/^\ufeff?sep=/i.test(text))
    throw new Error("计算来源暂不支持 sep= 分隔符指令，请使用普通 CSV/TSV。");
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  let column = 1,
    row = 1,
    cells = 1;
  for (
    let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    index < text.length && row <= maxRow;
    index++
  ) {
    const char = text[index];
    if (state === "quoted") {
      if (char === '"') {
        if (text[index + 1] === '"') index++;
        else state = "closed";
      }
      continue;
    }
    if (char === delimiter) {
      column++;
      cells++;
      state = "start";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      row++;
      column = 1;
      cells++;
      state = "start";
    } else if (char === '"' && state === "start") state = "quoted";
    else if (char === '"' || state === "closed")
      throw new Error(
        "来源文本的引号或字段边界不规范，未使用有歧义的数据计算。",
      );
    else state = "plain";
    if (column > 256 || cells > 100000)
      throw new Error("所读文本超过 256 列或 100000 个单元格的解析预算。");
  }
  if (state === "quoted")
    throw new Error("所选文本范围的引号未闭合，无法完整核对。");
}
