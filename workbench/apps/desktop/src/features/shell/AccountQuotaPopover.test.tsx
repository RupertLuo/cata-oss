import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountQuotaPopover } from "./AccountQuotaPopover";

afterEach(cleanup);

const account = {
  authenticated: true,
  access: "active" as const,
  capabilities: [],
  user: {
    id: "user-1",
    email: "rupeet@example.com",
    name: "rupeet",
    role: "user",
  },
};

describe("AccountQuotaPopover", () => {
  it("formats quota without exposing a plan and refreshes once per opening", async () => {
    const refresh = vi.fn(async () => undefined);
    render(
      <AccountQuotaPopover
        account={account}
        accountUsage={{
          rateLimits: { status: "unavailable" },
          tokenUsage: { status: "unavailable" },
          points: {
            status: "available",
            remainingPoints: 6_820,
            grantedPoints: 10_000,
            resetsAt: new Date(2026, 8, 25).getTime(),
          },
        }}
        onRefreshAccountUsage={refresh}
      />,
    );

    const trigger = screen.getByRole("button", { name: "账户用量" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);

    await waitFor(() => expect(screen.getByText("剩余用量")).toBeVisible());
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("6,820 积分")).toBeVisible();
    expect(screen.getByText("68%")).toBeVisible();
    expect(screen.getByText("9月25日")).toBeVisible();
    expect(screen.queryByText(/免费|200|500|800|档位|plan/i))
      .not.toBeInTheDocument();
    expect(refresh).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.queryByText("剩余用量")).not.toBeInTheDocument();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    fireEvent.click(trigger);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });

  it("renders unavailable values without a warning", async () => {
    render(
      <AccountQuotaPopover
        account={account}
        accountUsage={{
          rateLimits: { status: "unavailable" },
          tokenUsage: { status: "unavailable" },
          points: { status: "unavailable" },
        }}
        onRefreshAccountUsage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "账户用量" }));
    await waitFor(() => expect(screen.getAllByText("—")).toHaveLength(3));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders an invalid reset date as unavailable", async () => {
    render(
      <AccountQuotaPopover
        account={account}
        accountUsage={{
          rateLimits: { status: "unavailable" },
          tokenUsage: { status: "unavailable" },
          points: {
            status: "available",
            remainingPoints: 1_000,
            grantedPoints: 1_000,
            resetsAt: 8_640_000_000_000_001,
          },
        }}
        onRefreshAccountUsage={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "账户用量" }));
    await waitFor(() => expect(screen.getByText("—")).toBeVisible());
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });

  it("hides quota when signed out", () => {
    render(
      <AccountQuotaPopover
        account={{ authenticated: false, access: "signedOut", capabilities: [] }}
        accountUsage={null}
        onRefreshAccountUsage={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "账户用量" })).not.toBeInTheDocument();
    expect(screen.queryByText("剩余用量")).not.toBeInTheDocument();
  });
});
