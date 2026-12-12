import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MessageSquare } from "lucide-react";
import { afterEach, expect, it } from "vitest";

import { NavItemInfoCard } from "./NavItemInfoCard";

afterEach(cleanup);

function mockAnchorRect(): DOMRect {
  const rect = {
    bottom: 60,
    height: 32,
    left: 12,
    right: 240,
    top: 28,
    width: 228,
    x: 12,
    y: 28,
  };
  return { ...rect, toJSON: () => rect } as DOMRect;
}

it("renders nothing when closed", () => {
  const { container } = render(
    <NavItemInfoCard
      anchorRect={mockAnchorRect()}
      kind="project"
      open={false}
      rows={[{ label: "24 个对话串" }]}
      title="IB-Tools"
    />,
  );

  expect(container).toBeEmptyDOMElement();
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
});

it("renders nothing when there is no anchor rect", () => {
  const { container } = render(
    <NavItemInfoCard
      anchorRect={null}
      kind="project"
      open={true}
      rows={[{ label: "24 个对话串" }]}
      title="IB-Tools"
    />,
  );

  expect(container).toBeEmptyDOMElement();
});

it("renders the title and rows when open with an anchor rect", async () => {
  render(
    <NavItemInfoCard
      anchorRect={mockAnchorRect()}
      icon={<MessageSquare size={16} />}
      kind="project"
      open={true}
      rows={[
        { icon: <MessageSquare size={14} />, label: "24 个对话串" },
        { label: "D:/projects/IB-Tools", muted: true },
      ]}
      title="IB-Tools"
    />,
  );

  const card = screen.getByRole("tooltip");
  expect(card).toBeInTheDocument();
  await waitFor(() => {
    expect(screen.getByText("IB-Tools")).toBeVisible();
    expect(screen.getByText("24 个对话串")).toBeVisible();
  });

  const pathRow = screen.getByText("D:/projects/IB-Tools");
  expect(pathRow).toBeVisible();
  expect(pathRow.closest(".nav-item-info-card-row")).toHaveClass("nav-item-info-card-row-muted");
});
