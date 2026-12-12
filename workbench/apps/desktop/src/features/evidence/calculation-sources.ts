// Sources are resolved through the current Host catalog, then byte-verified before any arithmetic.
import { readCalculationTableInWorker } from "./calculation-table-worker";
import { readCalculationSnapshotBytes } from "./calculation-source-read-queue";
import { fileExtension } from "../common/file-name";
import type { EvidenceReference } from "./evidence-reference";
import { getEvidenceHost } from "../../platform/evidence-host";
import {
  parseEvidenceCalculation,
  type CalculationInput,
} from "./calculation-evidence";
import {
  evaluateEvidenceCalculation,
  type CalculationCell,
  type CalculationCells,
} from "./calculation-evaluator";

type TableInput = Extract<CalculationInput, { kind: "table" }>;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

const normalizeQuote = (text: string) =>
  text.normalize("NFKC").replace(/\s+/g, "");
async function verifyExtractedQuotes(
  bytes: Uint8Array,
  extension: string,
  inputs: Extract<CalculationInput, { kind: "extractedNumber" }>[],
  signal?: AbortSignal,
): Promise<void> {
  const match = (text: string, input: (typeof inputs)[number]) => {
    const quote = normalizeQuote(input.quote);
    if (!quote) throw new Error("提取数未提供可核对的原句。");
    if (text.length > 500000) throw new Error("来源文本超出原句核对预算。");
    if (!normalizeQuote(text).includes(quote))
      throw new Error("提取数的原句未在指定来源中匹配，未将其作为已核对输入。");
  };
  if (extension === "pdf") {
    if (bytes.byteLength > 8 * 1024 * 1024)
      throw new Error("PDF 超过 8 MiB 计算原句读取预算。");
    if (inputs.some((input) => !input.source.page))
      throw new Error("PDF 提取数缺少明确页码。");
    const [pdfjs, worker] = await Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]);
    if (signal?.aborted) throw new Error("计算来源读取已取消。");
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    const task = pdfjs.getDocument({ data: bytes.slice() });
    const abort = () => {
      void task.destroy().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = async () => {
        const document = await task.promise;
        const pages = new Map<number, string>();
        for (const input of inputs) {
          if (signal?.aborted) throw new Error("计算来源读取已取消。");
          const pageNumber = input.source.page!;
          if (pageNumber > document.numPages)
            throw new Error("政策来源页码不存在。");
          let text = pages.get(pageNumber);
          if (text === undefined) {
            const page = await document.getPage(pageNumber);
            const content = await page.getTextContent();
            if (content.items.length > 20000)
              throw new Error("来源页文本超出核对预算。");
            text = content.items
              .map((item) => ("str" in item ? item.str : ""))
              .join("");
            pages.set(pageNumber, text);
            page.cleanup();
          }
          match(text, input);
        }
      };
      await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort();
            reject(new Error("PDF 原句核对超时，请单独查看来源。"));
          }, 8000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      await task.destroy();
    }
  } else if (
    ["txt", "md", "markdown", "csv", "tsv"].includes(extension) &&
    inputs.every((input) => input.source.page === undefined)
  ) {
    if (bytes.byteLength > 2 * 1024 * 1024)
      throw new Error("来源文本超出原句核对预算。");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    for (const input of inputs) match(text, input);
  } else throw new Error("此提取数来源暂不支持原句核对。");
}

export async function loadCalculationEvidence(
  reference: EvidenceReference,
  threadId: string,
  isCurrent: () => boolean = () => true,
  signal?: AbortSignal,
) {
  const calculation = parseEvidenceCalculation(reference.calculation);
  const host = getEvidenceHost();
  if (!calculation || !host) throw new Error("计算证据暂不可用。");
  const current = () => {
    if (
      signal?.aborted ||
      !isCurrent() ||
      host !== getEvidenceHost()
    )
      throw new Error("来源会话已变化。");
  };
  const cells: CalculationCells = {};
  const snapshots: Record<
    string,
    { path: string; digest: string; hasNewerVersion?: boolean }
  > = {};
  const groups = new Map<string, CalculationInput[]>();
  for (const input of calculation.inputs) {
    const key = `${input.source.path}\0${input.source.digest}`;
    groups.set(key, [...(groups.get(key) ?? []), input]);
  }
  let total = 0;
  // Process one file at a time; retain only the at-most-4096 cited cells, not every workbook.
  for (const inputs of groups.values()) {
    current();
    const source = inputs[0].source;
    const snapshot = await host.resolve(threadId, {
      version: 1,
      path: source.path,
      digest: source.digest,
    });
    current();
    if (!snapshot.path || snapshot.digest !== source.digest)
      throw new Error("来源快照身份不一致。");
    const content = await readCalculationSnapshotBytes(
      snapshot.path,
      current,
      signal,
    );
    current();
    if (content.status !== "ok") throw new Error("无法读取计算来源快照。");
    if (content.base64.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4)
      throw new Error("来源文件超出计算读取预算。");
    const binary = atob(content.base64);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    total += bytes.byteLength;
    if (bytes.byteLength > MAX_SOURCE_BYTES || total > MAX_TOTAL_BYTES)
      throw new Error("来源文件超出计算读取预算。");
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    )
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    current();
    if (digest !== source.digest)
      throw new Error("计算来源与引用快照的 SHA-256 不一致。");
    const tableInputs = inputs.filter(
      (input): input is TableInput => input.kind === "table",
    );
    if (tableInputs.length)
      Object.assign(
        cells,
        await readCalculationTableInWorker(
          bytes,
          fileExtension(source.path),
          tableInputs,
          signal,
        ),
      );
    const extracted = inputs.filter(
      (
        input,
      ): input is Extract<CalculationInput, { kind: "extractedNumber" }> =>
        input.kind === "extractedNumber",
    );
    if (extracted.length)
      await verifyExtractedQuotes(
        bytes,
        fileExtension(source.path),
        extracted,
        signal,
      );
    for (const input of inputs) {
      current();
      snapshots[input.id] = {
        path: snapshot.path,
        digest,
        hasNewerVersion: snapshot.hasNewerVersion,
      };
    }
  }
  current();
  return {
    cells,
    snapshots,
    evaluation: evaluateEvidenceCalculation(calculation, cells),
  };
}
