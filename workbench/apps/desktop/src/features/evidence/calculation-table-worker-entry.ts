import { readCalculationTable } from "./calculation-table-reader";
import type { CalculationInput } from "./calculation-evidence";

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(value: unknown): void;
};
scope.onmessage = (
  event: MessageEvent<{
    bytes: ArrayBuffer;
    extension: string;
    inputs: Extract<CalculationInput, { kind: "table" }>[];
  }>,
) => {
  void readCalculationTable(
    new Uint8Array(event.data.bytes),
    event.data.extension,
    event.data.inputs,
  )
    .then((cells) => {
      scope.postMessage({ ok: true, cells });
    })
    .catch((error) =>
      scope.postMessage({
        ok: false,
        message: error instanceof Error ? error.message : "计算表格解析失败。",
      }),
    );
};
