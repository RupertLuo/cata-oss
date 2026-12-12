import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationWorkspaceLayout } from "./ConversationWorkspaceLayout";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const chat = <main aria-label="对话">chat</main>;
const preview = <aside aria-label="辅助面板">preview</aside>;
const tree = <aside aria-label="文件树">tree</aside>;

describe("ConversationWorkspaceLayout", () => {
  it("keeps the conversation mounted when resizing across the compact breakpoint", () => {
    vi.stubGlobal("innerWidth", 1_180);
    render(<ConversationWorkspaceLayout auxiliary={preview} explorer={tree} main={chat} />);
    const original = screen.getByRole("main", { name: "对话" });
    for (const width of [800, 1_180]) {
      vi.stubGlobal("innerWidth", width);
      fireEvent(window, new Event("resize"));
      expect(screen.getByRole("main", { name: "对话" })).toBe(original);
    }
  });

  it("renders chat, auxiliary content, and explorer as simultaneous siblings on wide screens", () => {
    vi.stubGlobal("innerWidth", 1_440);
    render(
      <ConversationWorkspaceLayout
        auxiliary={preview}
        explorer={tree}
        main={chat}
      />,
    );
    expect(screen.getByRole("main", { name: "对话" })).toBeVisible();
    expect(screen.getByRole("complementary", { name: "辅助面板" })).toBeVisible();
    expect(screen.getByRole("complementary", { name: "文件树" })).toBeVisible();
    expect(screen.queryByTestId("auxiliary-overlay")).not.toBeInTheDocument();
  });

  it("keeps compact auxiliary content and explorer as separate overlays", () => {
    vi.stubGlobal("innerWidth", 800);
    render(
      <ConversationWorkspaceLayout
        auxiliary={preview}
        explorer={tree}
        main={chat}
      />,
    );
    expect(screen.getByTestId("auxiliary-overlay")).toContainElement(
      screen.getByRole("complementary", { name: "辅助面板" }),
    );
    expect(screen.getByTestId("explorer-overlay")).toContainElement(
      screen.getByRole("complementary", { name: "文件树" }),
    );
    expect(screen.queryByRole("tab", { name: "文件" })).not.toBeInTheDocument();
  });

  it("marks the compact overlay that is visually hidden as unavailable to native surfaces", () => {
    vi.stubGlobal("innerWidth", 800);
    render(
      <ConversationWorkspaceLayout
        auxiliary={preview}
        explorer={tree}
        main={chat}
      />,
    );
    expect(screen.getByTestId("auxiliary-overlay")).toHaveAttribute(
      "data-catalyst-native-surface-hidden",
      "true",
    );
    expect(screen.getByTestId("explorer-overlay")).not.toHaveAttribute(
      "data-catalyst-native-surface-hidden",
    );
  });
});
