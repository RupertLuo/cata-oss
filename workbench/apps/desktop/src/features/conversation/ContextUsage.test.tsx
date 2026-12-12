import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextUsage } from "./ContextUsage";

afterEach(cleanup);

describe("ContextUsage", () => {
  it("displays projected native values with compact number formatting", () => {
    render(
      <ContextUsage
        usage={{
          activeContextTokens: 90_000,
          autoCompactScopeTokens: 90_000,
          autoCompactScopeLimit: 115_200,
          fullContextWindowLimit: 128_000,
          tokensUntilCompaction: 25_200,
        }}
      />,
    );

    expect(screen.getByLabelText("上下文用量")).toHaveTextContent("上下文90K/128K");
    expect(screen.getByLabelText("上下文用量")).toHaveAttribute(
      "title",
      "有效上限 115.2K · 距自动压缩 25.2K",
    );
    expect(screen.getByLabelText("上下文用量")).toHaveAttribute(
      "data-full-context-window",
      "128000",
    );
  });

  it("renders explicit zero values instead of treating them as unknown", () => {
    render(
      <ContextUsage
        usage={{
          activeContextTokens: 0,
          autoCompactScopeTokens: 0,
          autoCompactScopeLimit: 0,
          fullContextWindowLimit: 0,
          tokensUntilCompaction: 0,
        }}
      />,
    );

    const usage = screen.getByLabelText("上下文用量");
    expect(usage).toHaveTextContent("上下文0/0");
    expect(usage).toHaveAttribute("title", "有效上限 0 · 距自动压缩 0");
  });

  it("does not expose custom compression settings", () => {
    const onSave = vi.fn();
    render(
      <ContextUsage
        usage={{ activeContextTokens: 10_000, autoCompactScopeTokens: 10_000 }}
      />,
    );

    expect(screen.queryByText("自动压缩设置")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("压缩阈值")).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });
});
