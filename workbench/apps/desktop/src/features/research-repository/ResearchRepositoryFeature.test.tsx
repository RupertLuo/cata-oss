// Boundary: Renderer tests for the research-repository feature.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { initialBrokerReportsState } from "../../state/research-repository/broker-reports/state";
import { ResearchRepositoryFeature } from "./ResearchRepositoryFeature";

afterEach(cleanup);

it("renders one Workbench repository tab and refreshes only after the tab opens", async () => {
  const load = vi.fn();
  const refresh = vi.fn();
  const onBack = vi.fn();
  const closeReader = vi.fn();
  render(
    <ResearchRepositoryFeature
      binding={{
        authorityKey: "service-1:user-a",
        brokerReports: {
          recentlyRead: [],
          state: initialBrokerReportsState(),
          actions: {
            clearSearch: vi.fn(),
            closeReader,
            contentSource: vi.fn(),
            download: vi.fn(),
            load,
            loadRecent: vi.fn(),
            loadMoreRecent: vi.fn(),
            loadMore: vi.fn(),
            markRead: vi.fn(),
            openReport: vi.fn(),
            reloadLatest: vi.fn(),
            refresh,
            search: vi.fn(),
            setScrollTop: vi.fn(),
          },
        },
      }}
      onBack={onBack}
      titlebarLeading={<button type="button">展开侧栏</button>}
    />,
  );

  expect(screen.getByRole("region", { name: "研报仓库" })).toBeVisible();
  const navigation = screen.getByRole("banner", { name: "研报仓库导航" });
  expect(navigation).toHaveClass("product-titlebar", "research-repository-titlebar");
  expect(screen.getByRole("heading", { name: "研报仓库" })).toBeVisible();
  expect(screen.getAllByRole("tab")).toHaveLength(1);
  const tab = screen.getByRole("tab", { name: "券商研报" });
  const panel = screen.getByRole("tabpanel", { name: "券商研报" });
  expect(tab).toHaveAttribute("aria-selected", "true");
  expect(tab).toHaveAttribute("aria-controls", panel.id);
  expect(panel).toHaveAttribute("aria-labelledby", tab.id);
  expect(panel).toHaveClass("research-repository-tabpanel");
  expect(navigation.querySelector("[data-catalyst-tabs-indicator]"))
    .toHaveClass("research-repository-tab-pill");
  expect(screen.getByRole("button", { name: "展开侧栏" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "返回研报仓库总览" }));
  expect(closeReader).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "返回上一页" }));
  expect(onBack).toHaveBeenCalledOnce();
  expect(load).toHaveBeenCalledOnce();
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

it("reloads when the account authority changes on the same service", async () => {
  const load = vi.fn();
  const refresh = vi.fn();
  const binding = (authorityKey: string) => ({
    authorityKey,
    brokerReports: {
      recentlyRead: [],
      state: initialBrokerReportsState(),
      actions: {
        clearSearch: vi.fn(),
        closeReader: vi.fn(),
        contentSource: vi.fn(),
        download: vi.fn(),
        load,
        loadRecent: vi.fn(),
        loadMoreRecent: vi.fn(),
        loadMore: vi.fn(),
        markRead: vi.fn(),
        openReport: vi.fn(),
        reloadLatest: vi.fn(),
        refresh,
        search: vi.fn(),
        setScrollTop: vi.fn(),
      },
    },
  });
  const { rerender } = render(
    <ResearchRepositoryFeature binding={binding("service-1:user-a")} />,
  );
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

  rerender(<ResearchRepositoryFeature binding={binding("service-1:user-b")} />);

  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(refresh).toHaveBeenCalledTimes(2);
});
