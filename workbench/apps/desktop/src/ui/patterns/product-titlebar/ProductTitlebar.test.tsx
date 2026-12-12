import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProductTitlebar } from "./ProductTitlebar";

afterEach(cleanup);

describe("ProductTitlebar", () => {
  it("composes leading, back, title, and product-owned content slots", () => {
    const onBack = vi.fn();
    render(
      <ProductTitlebar
        aria-label="示例产品导航"
        className="example-titlebar"
        onBack={onBack}
        title="示例产品"
        titlebarLeading={<button type="button">展开侧栏</button>}
      >
        <div role="tablist">产品标签</div>
      </ProductTitlebar>,
    );

    const titlebar = screen.getByRole("banner", { name: "示例产品导航" });
    expect(titlebar).toHaveClass("product-titlebar", "example-titlebar");
    expect(screen.getByRole("heading", { name: "示例产品" })).toBeVisible();
    expect(screen.getByRole("button", { name: "展开侧栏" })).toBeVisible();
    expect(screen.getByRole("tablist")).toHaveTextContent("产品标签");

    fireEvent.click(screen.getByRole("button", { name: "返回上一页" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("omits the optional back action without changing the title frame", () => {
    render(
      <ProductTitlebar aria-label="只读导航" title="只读产品" />,
    );

    expect(screen.getByRole("heading", { name: "只读产品" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "返回上一页" }))
      .not.toBeInTheDocument();
  });
});
