import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readCssEntry } from "../../test/read-css-entry";
import { PRODUCT_FEATURE_LOAD_TIMEOUT_MS, ProductFeatureBoundary } from "./ProductFeatureBoundary";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ProductFeatureBoundary", () => {
  it("shows a loading state and keeps the loaded feature mounted while inactive", async () => {
    let resolve!: (module: { default: typeof Feature }) => void;
    const loader = vi.fn(() => new Promise<{ default: typeof Feature }>((done) => {
      resolve = done;
    }));
    const view = render(
      <ProductFeatureBoundary
        active
        label="精选频道"
        loader={loader}
        props={{ instance: "first" }}
        visited
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("正在加载精选频道");
    await act(async () => resolve({ default: Feature }));
    expect(await screen.findByTestId("product-instance")).toHaveTextContent("first");
    expect(screen.getByTestId("product-boundary")).toHaveClass("product-feature-boundary");

    view.rerender(
      <ProductFeatureBoundary
        active={false}
        label="精选频道"
        loader={loader}
        props={{ instance: "first" }}
        visited
      />,
    );
    expect(screen.getByTestId("product-boundary")).toHaveAttribute("hidden");
    expect(screen.getByTestId("product-instance")).toBeInTheDocument();
    expect(loader).toHaveBeenCalledOnce();
  });

  it("owns the full-height flex and clipping contract for every product", () => {
    const css = readCssEntry(resolve(process.cwd(), "src/features/shell/WorkbenchShell.css"));
    const ownerCss = readCssEntry(
      resolve(process.cwd(), "src/features/shell/ProductFeatureBoundary.css"),
    );
    expect(css).toMatch(
      /\.product-feature-boundary\s*\{[^}]*display:\s*flex[^}]*flex:\s*1[^}]*min-height:\s*0[^}]*overflow:\s*hidden/s,
    );
    expect(css).toMatch(
      /\.product-feature-boundary\[hidden\]\s*\{[^}]*display:\s*none/s,
    );
    expect(ownerCss).toContain(".product-feature-boundary");
  });

  it("bounds a stalled import and ignores its late completion after retry", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let finishFirst!: (module: { default: typeof Feature }) => void;
    let finishRetry!: (module: { default: typeof Feature }) => void;
    const loader = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRetry = resolve; }));
    render(
      <ProductFeatureBoundary active label="会议" loader={loader}
        props={{ instance: "current" }} visited />,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(PRODUCT_FEATURE_LOAD_TIMEOUT_MS); });
    expect(screen.getByRole("alert")).toHaveTextContent("会议加载失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("status")).toHaveTextContent("正在加载会议");
    await act(async () => { finishFirst({ default: Feature }); });
    expect(screen.queryByTestId("product-instance")).not.toBeInTheDocument();
    await act(async () => { finishRetry({ default: Feature }); });
    expect(screen.getByTestId("product-instance")).toHaveTextContent("current");
    expect(loader).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a failed dynamic import with a fresh lazy component", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error("chunk unavailable"))
      .mockResolvedValueOnce({ default: Feature });
    render(
      <ProductFeatureBoundary
        active
        label="研报仓库"
        loader={loader}
        props={{ instance: "retry" }}
        visited
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("研报仓库加载失败");
    expect(screen.getByRole("alert")).toHaveTextContent("请重试；如持续发生，请重启 Cata。");
    expect(screen.getByRole("button", { name: "复制问题详情" })).toBeVisible();
    expect(screen.queryByText("chunk unavailable")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    expect(await screen.findByTestId("product-instance")).toHaveTextContent("retry");
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

function Feature({ instance }: { instance: string }) {
  return <div data-testid="product-instance">{instance}</div>;
}
