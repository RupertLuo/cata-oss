import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarketSearch } from "./MarketSearch";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { MarketSymbol } from "../../local-backend/selected-channel/home/market";
const stock = { code: "00700.HK", name: "腾讯控股" };
it("explains an outdated service without retrying unavailable routes", async () => {
  vi.useFakeTimers();
  const search = vi.fn().mockRejectedValue(new LocalApiError(404, {
    code: "not_found", message: "Not found",
  }));
  render(<MarketSearch search={search} active symbols={[]} disabled={false} onAdd={vi.fn()} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "茅台" } });
  await act(() => vi.advanceTimersByTimeAsync(350));
  expect(screen.getByRole("status")).toHaveTextContent("请更新并重启应用");
  await act(() => vi.advanceTimersByTimeAsync(60000));
  expect(search).toHaveBeenCalledOnce();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
it("debounces typing and IME, caches results, and marks existing stocks", async () => {
  vi.useFakeTimers();
  const search = vi.fn(async () => [stock]);
  render(
    <MarketSearch
      search={search}
      active
      symbols={[stock]}
      disabled={false}
      onAdd={vi.fn()}
    />,
  );
  const input = screen.getByRole("searchbox", { name: "搜索股票" });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "腾" } });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(search).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "腾讯" } });
  fireEvent.compositionEnd(input);
  await act(() => vi.advanceTimersByTimeAsync(349));
  expect(search).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(search).toHaveBeenCalledOnce();
  expect(
    screen.getByRole("button", { name: "已添加腾讯控股 00700.HK" }),
  ).toBeDisabled();
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.change(input, { target: { value: "腾讯" } });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(search).toHaveBeenCalledOnce();
});
it("aborts obsolete queries and never renders their late responses", async () => {
  vi.useFakeTimers();
  let resolveOld!: (rows: MarketSymbol[]) => void;
  const search = vi.fn((query: string, _signal?: AbortSignal) =>
    query === "腾讯"
      ? new Promise<MarketSymbol[]>((resolve) => {
          resolveOld = resolve;
        })
      : Promise.resolve([{ code: "600519.SH", name: "贵州茅台" }]),
  );
  const add = vi.fn();
  const view = render(
    <MarketSearch
      search={search}
      active
      symbols={[]}
      disabled={false}
      onAdd={add}
    />,
  );
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "腾讯" } });
  await act(() => vi.advanceTimersByTimeAsync(350));
  fireEvent.change(input, { target: { value: "茅台" } });
  expect(search.mock.calls[0][1]?.aborted).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(350));
  await act(async () => resolveOld([stock]));
  expect(screen.queryByRole("button", { name: /添加腾讯/ })).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "添加贵州茅台 600519.SH" }),
  );
  expect(add).toHaveBeenCalledWith({ code: "600519.SH", name: "贵州茅台" });
  view.unmount();
  expect(search.mock.calls[1][1]?.aborted).toBe(true);
});
