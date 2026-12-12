import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CalculationInputCells } from "./CalculationInputCells";
import { readCalculationTableInWorker } from "./calculation-table-worker";
import { readCalculationSnapshotBytes } from "./calculation-source-read-queue";

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage?: (event: { data: unknown }) => void;
  onerror?: unknown;
  onmessageerror?: unknown;
  terminate = vi.fn();
  postMessage = vi.fn();
  constructor() {
    FakeWorker.instances.push(this);
  }
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeWorker.instances = [];
});
it("terminates the single active worker on close, skips cancelled queued jobs, and hard-stops a hung parser", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  const first = new AbortController(),
    second = new AbortController();
  const a = readCalculationTableInWorker(
    new Uint8Array(),
    "csv",
    [],
    first.signal,
  ).catch((e) => e.message);
  const b = readCalculationTableInWorker(
    new Uint8Array(),
    "csv",
    [],
    second.signal,
  ).catch((e) => e.message);
  expect(FakeWorker.instances).toHaveLength(1);
  second.abort();
  first.abort();
  expect(await a).toContain("取消");
  expect(await b).toContain("取消");
  expect(FakeWorker.instances[0].terminate).toHaveBeenCalledTimes(1);
  const hung = readCalculationTableInWorker(new Uint8Array(), "xlsx", []).catch(
    (e) => e.message,
  );
  expect(FakeWorker.instances).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(8000);
  expect(await hung).toContain("8 秒");
  expect(FakeWorker.instances[1].terminate).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it("serializes uncancellable Host reads and skips a cancelled queued read", async () => {
  let finish: ((v: any) => void) | undefined;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ status: "ok", base64: "" });
  vi.stubGlobal("catalystDesktop", { readFileBytes: read });
  const first = readCalculationSnapshotBytes("/first", () => {});
  let active = true;
  const cancelled = readCalculationSnapshotBytes("/cancelled", () => {
    if (!active) throw Error("cancelled");
  }).catch((e) => e.message);
  const third = readCalculationSnapshotBytes("/third", () => {});
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
  active = false;
  finish!({ status: "ok", base64: "" });
  await first;
  expect(await cancelled).toBe("cancelled");
  await third;
  expect(read.mock.calls.map((c) => c[0])).toEqual(["/first", "/third"]);
});
it("immediately removes cancelled queued reads while retaining an aborted in-flight RPC slot", async () => {
  let finish: ((v: any) => void) | undefined;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ status: "ok", base64: "" });
  vi.stubGlobal("catalystDesktop", { readFileBytes: read });
  const active = new AbortController();
  const first = readCalculationSnapshotBytes(
    "/first",
    () => {},
    active.signal,
  ).catch((e) => e.message);
  const jobs = Array.from({ length: 8 }, (_, i) => {
    const signal = new AbortController();
    return {
      signal,
      result: readCalculationSnapshotBytes(
        `/queued-${i}`,
        () => {},
        signal.signal,
      ).catch((e) => e.message),
    };
  });
  for (const job of jobs) job.signal.abort();
  active.abort();
  expect(await first).toContain("取消");
  for (const job of jobs) expect(await job.result).toContain("取消");
  const valid = readCalculationSnapshotBytes("/valid", () => {});
  expect(read).toHaveBeenCalledTimes(1);
  finish!({ status: "ok", base64: "" });
  await valid;
  expect(read.mock.calls.map((c) => c[0])).toEqual(["/first", "/valid"]);
});
it("mounts no rows while collapsed and no more than 100 cells per visible page", () => {
  const cells = Array.from({ length: 4096 }, (_, i) => ({
    sheet: "Data",
    row: i + 1,
    column: 1,
    raw: String(i),
  }));
  render(
    <CalculationInputCells cells={cells} disabled={false} onOpen={() => {}} />,
  );
  expect(screen.queryAllByRole("row")).toHaveLength(0);
  const details = screen
    .getByText("4096 个原始单元格 · 点击坐标查看原文")
    .closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  expect(screen.getAllByRole("row")).toHaveLength(101);
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(screen.getAllByRole("row")).toHaveLength(101);
  expect(screen.getByRole("button", { name: "Data!A101" })).toBeVisible();
});
