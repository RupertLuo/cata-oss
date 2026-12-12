import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RssCategoryTabs } from "./RssCategoryTabs";

const categories = [
  { category: "宏观", sortOrder: 20, sourceCount: 2 },
  { category: "产业", sortOrder: 10, sourceCount: 1 },
  { category: "半导体", sortOrder: 30, sourceCount: 4 },
];

let resizeCallbacks: ResizeObserverCallback[] = [];
let originalScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;
const scrollIntoView = vi.fn();

class ResizeObserverStub {
  constructor(callback: ResizeObserverCallback) {
    resizeCallbacks.push(callback);
  }

  observe() {}

  disconnect() {}
}

function viewportFrom(container: HTMLElement) {
  const viewport = container.querySelector<HTMLDivElement>(".rss-category-viewport");
  expect(viewport).not.toBeNull();
  return viewport!;
}

function setScrollGeometry(
  viewport: HTMLDivElement,
  {
    clientWidth,
    scrollLeft,
    scrollWidth,
  }: { clientWidth: number; scrollLeft: number; scrollWidth: number },
) {
  Object.defineProperties(viewport, {
    clientWidth: { configurable: true, value: clientWidth },
    scrollLeft: { configurable: true, value: scrollLeft, writable: true },
    scrollWidth: { configurable: true, value: scrollWidth },
  });
}

beforeEach(() => {
  resizeCallbacks = [];
  scrollIntoView.mockReset();
  originalScrollIntoView = Element.prototype.scrollIntoView;
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
    writable: true,
  });
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalScrollIntoView) {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});

describe("RssCategoryTabs", () => {
  it("keeps All fixed and preserves the server category order in the viewport", () => {
    const { container } = render(
      <RssCategoryTabs categories={categories} onChange={vi.fn()} value={null} />,
    );
    const viewport = viewportFrom(container);
    const allTab = screen.getByRole("tab", { name: "全部行业" });
    const dynamicTabs = within(viewport).getAllByRole("tab");

    expect(viewport.contains(allTab)).toBe(false);
    expect(dynamicTabs.map((tab) => tab.textContent)).toEqual(["宏观", "产业", "半导体"]);
    expect(screen.getAllByRole("tab").map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);
  });

  it("shows no direction control when every dynamic category fits", () => {
    const { container } = render(
      <RssCategoryTabs categories={categories} onChange={vi.fn()} value={null} />,
    );
    const viewport = viewportFrom(container);
    setScrollGeometry(viewport, { clientWidth: 400, scrollLeft: 0, scrollWidth: 400 });

    fireEvent.scroll(viewport);

    expect(screen.queryByRole("button", { name: "显示前面的行业分类" })).toBeNull();
    expect(screen.queryByRole("button", { name: "显示后面的行业分类" })).toBeNull();
  });

  it("updates direction controls at the start, middle, and end of overflow", () => {
    const { container } = render(
      <RssCategoryTabs categories={categories} onChange={vi.fn()} value={null} />,
    );
    const viewport = viewportFrom(container);

    setScrollGeometry(viewport, { clientWidth: 200, scrollLeft: 0, scrollWidth: 500 });
    fireEvent.scroll(viewport);
    expect(screen.queryByRole("button", { name: "显示前面的行业分类" })).toBeNull();
    expect(screen.getByRole("button", { name: "显示后面的行业分类" })).toBeVisible();

    setScrollGeometry(viewport, { clientWidth: 200, scrollLeft: 120, scrollWidth: 500 });
    fireEvent.scroll(viewport);
    expect(screen.getByRole("button", { name: "显示前面的行业分类" })).toBeVisible();
    expect(screen.getByRole("button", { name: "显示后面的行业分类" })).toBeVisible();

    setScrollGeometry(viewport, { clientWidth: 200, scrollLeft: 300, scrollWidth: 500 });
    fireEvent.scroll(viewport);
    expect(screen.getByRole("button", { name: "显示前面的行业分类" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "显示后面的行业分类" })).toBeNull();
  });

  it("recalculates overflow when the viewport resizes", () => {
    const { container } = render(
      <RssCategoryTabs categories={categories} onChange={vi.fn()} value={null} />,
    );
    const viewport = viewportFrom(container);
    setScrollGeometry(viewport, { clientWidth: 400, scrollLeft: 0, scrollWidth: 400 });
    fireEvent.scroll(viewport);
    expect(screen.queryByRole("button", { name: "显示后面的行业分类" })).toBeNull();

    setScrollGeometry(viewport, { clientWidth: 200, scrollLeft: 0, scrollWidth: 500 });
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });

    expect(screen.getByRole("button", { name: "显示后面的行业分类" })).toBeVisible();
  });

  it("scrolls by one viewport in either direction", () => {
    const { container } = render(
      <RssCategoryTabs categories={categories} onChange={vi.fn()} value={null} />,
    );
    const viewport = viewportFrom(container);
    const scrollBy = vi.fn();
    Object.defineProperty(viewport, "scrollBy", { configurable: true, value: scrollBy });

    setScrollGeometry(viewport, { clientWidth: 200, scrollLeft: 100, scrollWidth: 500 });
    fireEvent.scroll(viewport);
    fireEvent.click(screen.getByRole("button", { name: "显示后面的行业分类" }));
    expect(scrollBy).toHaveBeenLastCalledWith({ behavior: "smooth", left: 200 });

    fireEvent.click(screen.getByRole("button", { name: "显示前面的行业分类" }));
    expect(scrollBy).toHaveBeenLastCalledWith({ behavior: "smooth", left: -200 });
  });

  it("reveals focused and newly selected dynamic tabs while preserving keyboard focus", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <RssCategoryTabs categories={categories} onChange={onChange} value={null} />,
    );
    const tabs = screen.getAllByRole("tab");

    tabs[0]?.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(tabs[1]).toHaveFocus();
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "smooth",
      block: "nearest",
      inline: "nearest",
    });

    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(tabs[3]).toHaveFocus();
    fireEvent.keyDown(tabs[3]!, { key: "Home" });
    expect(tabs[0]).toHaveFocus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(tabs[3]).toHaveFocus();

    scrollIntoView.mockClear();
    rerender(<RssCategoryTabs categories={categories} onChange={onChange} value="产业" />);
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "nearest",
      inline: "nearest",
    });

    fireEvent.click(screen.getByRole("tab", { name: "宏观" }));
    expect(onChange).toHaveBeenCalledWith("宏观");
  });

  it("uses instant scrolling when the user requests reduced motion", () => {
    vi.mocked(window.matchMedia).mockReturnValue({ matches: true } as MediaQueryList);
    render(<RssCategoryTabs categories={categories} onChange={vi.fn()} value={null} />);

    screen.getByRole("tab", { name: "半导体" }).focus();

    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "auto",
      block: "nearest",
      inline: "nearest",
    });
  });
});
