import { createHash, webcrypto } from "node:crypto";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CalculationEvidencePreview } from "./CalculationEvidencePreview";
import { previewTargetFromPathLink } from "../preview/preview-format";
import type { CalculationPreviewTicket } from "./calculation-preview-ticket";
import { DocumentPreview } from "../preview/DocumentPreview";
import { resolveEvidencePreview } from "./evidence-source";

const csv = "met,resolved\n36,39\n34,37\n41,45\n";
const digest = createHash("sha256").update(csv).digest("hex");
const source = {
  type: "artifact" as const,
  path: "materials/tickets.csv",
  digest,
};
function ticket(expected = "91.7%"): CalculationPreviewTicket {
  return {
    id: "opaque",
    threadId: "actual-thread",
    reference: {
      version: 1,
      title: "Email 三天合计达成率",
      source,
      calculation: {
        version: 1,
        inputs: [
          {
            id: "met",
            label: "达标工单",
            kind: "table",
            source,
            ranges: [{ startRow: 2, endRow: 4, startColumn: 1, endColumn: 1 }],
            reduce: "sum",
          },
          {
            id: "resolved",
            label: "已解决工单",
            kind: "table",
            source,
            ranges: [{ startRow: 2, endRow: 4, startColumn: 2, endColumn: 2 }],
            reduce: "sum",
          },
        ],
        steps: [{ id: "rate", op: "divide", args: ["met", "resolved"] }],
        result: { ref: "rate", format: "percent", digits: 1, expected },
      },
    },
  };
}
function host(content = csv) {
  vi.stubGlobal("crypto", webcrypto);
  const resolve = vi.fn(async () => ({
    path: "/snapshots/tickets.csv",
    digest,
    hasNewerVersion: false,
  }));
  const readFileBytes = vi.fn(async () => ({
    status: "ok",
    base64: Buffer.from(content).toString("base64"),
  }));
  vi.stubGlobal("catalystDesktop", { evidence: { resolve }, readFileBytes });
  return { resolve, readFileBytes };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows actual source cells, summed operands and precise arithmetic, then opens an exact original cell", async () => {
  const ports = host();
  const open = vi.fn();
  render(
    <CalculationEvidencePreview ticket={ticket()} onOpenFilePath={open} />,
  );
  await screen.findByText("91.7%");
  expect(screen.getByText("111 ÷ 121 = 111/121")).toBeVisible();
  expect(screen.getByText("与回复中的结果一致")).toBeVisible();
  expect(screen.getByText("36")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Sheet1!A2" }));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(previewTargetFromPathLink(open.mock.calls[0][0])).toMatchObject({
    path: "/snapshots/tickets.csv",
    evidence: { digest, table: { sheet: "Sheet1", row: 2, column: 1 } },
  });
  expect(ports.resolve).toHaveBeenLastCalledWith("actual-thread", {
    version: 1,
    path: source.path,
    digest,
  });
});
it("shows an explicit claimed-result mismatch instead of adjusting source values", async () => {
  host();
  render(<CalculationEvidencePreview ticket={ticket("95.0%")} />);
  expect(
    await screen.findByText("与回复声明不一致（声明：95.0%）"),
  ).toBeVisible();
  expect(screen.getByText("91.7%")).toBeVisible();
});
it("fails closed on changed bytes, offers retry and does not show a verified result", async () => {
  const ports = host(csv.replace("36", "96"));
  render(<CalculationEvidencePreview ticket={ticket()} />);
  await screen.findByText("尚未完成计算核对");
  expect(screen.queryByText("91.7%")).toBeNull();
  ports.readFileBytes.mockResolvedValue({
    status: "ok",
    base64: Buffer.from(csv).toString("base64"),
  });
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("91.7%")).toBeVisible();
});
it("routes the existing document preview to calculation view without entering an editable Office session", async () => {
  host();
  render(
    <DocumentPreview
      target={{
        path: "/snapshots/tickets.csv",
        name: "计算依据",
        calculation: ticket(),
      }}
      onOpenWithDefault={() => {
        throw new Error("must remain readonly");
      }}
    />,
  );
  expect(await screen.findByText("111 ÷ 121 = 111/121")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
});
it("does not read an inactive calculation tab", async () => {
  const ports = host();
  render(<CalculationEvidencePreview ticket={ticket()} active={false} />);
  await Promise.resolve();
  expect(ports.resolve).not.toHaveBeenCalled();
});
it("reuses the finished current-tab calculation without reparsing when switching away and back", async () => {
  const ports = host();
  const context = ticket();
  const view = render(<CalculationEvidencePreview ticket={context} active />);
  await screen.findByText("91.7%");
  const reads = ports.readFileBytes.mock.calls.length;
  view.rerender(<CalculationEvidencePreview ticket={context} active={false} />);
  view.rerender(<CalculationEvidencePreview ticket={context} active />);
  await screen.findByText("91.7%");
  expect(ports.readFileBytes).toHaveBeenCalledTimes(reads);
});
it("reuses the same trusted ticket and loaded data when clicking the same number again", async () => {
  const ports = host();
  const reference = ticket().reference;
  const first = previewTargetFromPathLink(
    (await resolveEvidencePreview(reference, "actual-thread")).path,
  );
  const view = render(
    <DocumentPreview target={first} onOpenWithDefault={() => {}} />,
  );
  await screen.findByText("91.7%");
  const reads = ports.readFileBytes.mock.calls.length;
  const second = previewTargetFromPathLink(
    (
      await resolveEvidencePreview(
        JSON.parse(JSON.stringify(reference)),
        "actual-thread",
      )
    ).path,
  );
  expect(second.calculation).toBe(first.calculation);
  view.rerender(
    <DocumentPreview target={second} onOpenWithDefault={() => {}} />,
  );
  await screen.findByText("91.7%");
  expect(ports.readFileBytes).toHaveBeenCalledTimes(reads);
});
it("does not publish a late result from a replaced task", async () => {
  const ports = host();
  let finish:
    | ((v: { path: string; digest: string; hasNewerVersion: boolean }) => void)
    | undefined;
  ports.resolve.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<CalculationEvidencePreview ticket={ticket()} />);
  const next = ticket("100.0%");
  next.threadId = "new-thread";
  view.rerender(<CalculationEvidencePreview ticket={next} />);
  await screen.findByText("与回复声明不一致（声明：100.0%）");
  finish!({ path: "/old", digest, hasNewerVersion: false });
  await Promise.resolve();
  expect(screen.queryByText("与回复中的结果一致")).toBeNull();
  expect(ports.readFileBytes).not.toHaveBeenCalledWith("/old");
});

import { readCalculationTable } from "./calculation-table-reader";
vi.mock("./calculation-table-worker", () => ({
  readCalculationTableInWorker: (
    ...args: Parameters<typeof readCalculationTable>
  ) => readCalculationTable(...args),
}));
