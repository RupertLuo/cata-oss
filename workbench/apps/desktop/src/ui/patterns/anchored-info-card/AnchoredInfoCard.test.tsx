import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AnchoredInfoCard } from "./AnchoredInfoCard";

afterEach(cleanup);

describe("AnchoredInfoCard", () => {
  it("keeps closed and unanchored content out of the document", () => {
    const { rerender } = render(
      <AnchoredInfoCard anchorRect={rect()} open={false}>
        项目信息
      </AnchoredInfoCard>,
    );
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    rerender(
      <AnchoredInfoCard anchorRect={null} open>
        项目信息
      </AnchoredInfoCard>,
    );
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("portals open content and positions it from the supplied anchor rect", async () => {
    const reads = vi.fn();
    render(
      <main data-testid="owner">
        <AnchoredInfoCard anchorRect={rect(reads)} open>
          项目信息
        </AnchoredInfoCard>
      </main>,
    );

    const tooltip = await screen.findByRole("tooltip", { name: "项目信息" });
    expect(tooltip).toBeVisible();
    expect(tooltip.closest("[data-catalyst-tooltip-positioner]")).not.toBeNull();
    expect(screen.getByTestId("owner")).not.toContainElement(tooltip);
    await waitFor(() => expect(reads).toHaveBeenCalled());
  });
});

function rect(onRead: () => void = () => undefined): DOMRect {
  const values = {
    bottom: 60,
    height: 32,
    left: 12,
    right: 240,
    top: 28,
    width: 228,
    x: 12,
    y: 28,
  };
  return new Proxy(
    { ...values, toJSON: () => values } as DOMRect,
    {
      get(target, property, receiver) {
        if (property in values) onRead();
        return Reflect.get(target, property, receiver);
      },
    },
  );
}
