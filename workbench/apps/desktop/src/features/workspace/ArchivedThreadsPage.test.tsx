// Boundary: Renderer tests for archived-thread page behavior.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ArchivedThreadsPage } from "./ArchivedThreadsPage";
import { RelativeTimeClockProvider } from "./RelativeTimeClock";
import type { MeetingFeatureBinding } from "../meeting/binding";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ArchivedThreadsPage", () => {
  it("assigns scrolling to the page and preserves the archived-row flex label", () => {
    const pageCss = readFileSync(resolve(import.meta.dirname, "ArchivedThreadsPage.css"), "utf8");
    const navigationCss = readFileSync(resolve(import.meta.dirname, "WorkspaceNavigation.css"), "utf8");

    expect(pageCss).toMatch(/\.archived-threads-page\s*\{[^}]*flex:\s*1 1 auto/s);
    expect(pageCss).toMatch(/\.archived-threads-page\s*\{[^}]*min-height:\s*0/s);
    expect(pageCss).toMatch(/\.archived-threads-page\s*\{[^}]*overflow-y:\s*auto/s);
    expect(navigationCss).not.toMatch(/\.thread-row span\s*\{/);
    expect(navigationCss).toMatch(/\.thread-row \.thread-row-title\s*\{/);
  });

  it("shows archived tasks in the main view and delegates restoring", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-04T12:00:00.000Z"));
    const restore = vi.fn();
    render(
      <RelativeTimeClockProvider>
        <ArchivedThreadsPage
          onDeleteThread={vi.fn()}
          onUnarchiveThread={restore}
          threadMetadata={{}}
          threadOrder={["archived-1"]}
          threads={{
            "archived-1": {
              id: "archived-1",
              name: "历史报告",
              preview: "old preview",
              ephemeral: false,
              modelProvider: "catalyst",
              cwd: "/project",
              turns: [{
                id: "turn-1",
                state: "completed",
                items: [],
                completedAt: Date.now() / 1_000 - 86_400,
              }],
            },
          }}
        />
      </RelativeTimeClockProvider>,
    );
    expect(screen.getByRole("heading", { name: "已归档" })).toBeVisible();
    expect(screen.getByText("1天前")).toHaveClass("thread-relative-time");
    expect(screen.queryByRole("button", { name: "对话操作" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect(restore).toHaveBeenCalledWith("archived-1");
  });

  it("requires confirmation before permanently deleting an archived task", async () => {
    vi.useFakeTimers();
    const remove = vi.fn();
    render(
      <RelativeTimeClockProvider>
        <ArchivedThreadsPage
          onDeleteThread={remove}
          threadMetadata={{}}
          threadOrder={["archived-1"]}
          threads={{
            "archived-1": {
              id: "archived-1",
              name: "历史报告",
              preview: "old preview",
              ephemeral: false,
              modelProvider: "catalyst",
              cwd: "/project",
              turns: [],
            },
          }}
        />
      </RelativeTimeClockProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    expect(screen.getByRole("alertdialog", { name: "永久删除“历史报告”？" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    fireEvent.click(screen.getByRole("button", { name: "确认永久删除" }));
    await vi.advanceTimersByTimeAsync(1);
    expect(remove).toHaveBeenCalledWith("archived-1");
  });

  it("shows a scoped failure notice when the archived list failed to load", () => {
    render(
      <RelativeTimeClockProvider>
        <ArchivedThreadsPage
          failure={{
            status: null,
            code: "archived_threads_unavailable",
            message: "The archived conversation list could not be loaded.",
            action: "Reopen the archived view to retry.",
            retryable: null,
            diagnostic: null,
          }}
          onDeleteThread={vi.fn()}
          threadMetadata={{}}
          threadOrder={[]}
          threads={{}}
        />
      </RelativeTimeClockProvider>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "已归档任务暂时无法加载。",
    );
  });

  it("keeps tasks open by default and loads archived meetings when expanded", async () => {
    const loadArchived = vi.fn(async () => undefined);
    const restore = vi.fn(async () => ({}));
    const permanentlyDelete = vi.fn(async () => ({}));
    const meeting = {
      state: {
        archivedList: [{
          meetingId: "meeting-1",
          title: "季度复盘",
          kind: "imported",
          lifecycle: "trashed",
          createdAtMs: Date.parse("2026-07-09T00:00:00Z"),
          updatedAtMs: Date.parse("2026-07-09T00:00:00Z"),
          endedAtMs: null,
          sourceCount: 1,
          recordingCount: 0,
          activeJob: null,
          workflow: { primary: "trashed", allowedActions: ["restore", "delete"] },
        }],
        archivedLoading: false,
        archivedReadFailure: null,
      },
      actions: { loadArchived, restore, permanentlyDelete },
    } as unknown as MeetingFeatureBinding;
    render(
      <RelativeTimeClockProvider>
        <ArchivedThreadsPage
          meeting={meeting}
          onDeleteThread={vi.fn()}
          threadMetadata={{}}
          threadOrder={[]}
          threads={{}}
        />
      </RelativeTimeClockProvider>,
    );

    expect(screen.getByRole("button", { name: /任务/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /会议纪要/ })).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: /会议纪要/ }));
    expect(await screen.findByText("季度复盘")).toBeVisible();
    expect(loadArchived).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    expect(restore).toHaveBeenCalledWith("meeting-1");
  });
});
