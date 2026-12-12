import { fireEvent, render, screen } from "@testing-library/react";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { DesktopUpdateState } from "../../state/desktop-update";
import { readCssEntry } from "../../test/read-css-entry";
import { DesktopUpdateTag } from "./DesktopUpdateTag";

const update = (state: DesktopUpdateState["state"], progressPercent?: number): DesktopUpdateState => {
  if (state === "idle" || state === "checking") return { state };
  if (state === "failed") return { state, retryable: true };
  if (state === "downloading") {
    return { state, version: "0.1.4", progressPercent: progressPercent ?? 0 };
  }
  if (state === "confirming") {
    return {
      state,
      version: "0.1.4",
      readiness: { schemaVersion: 1, complete: true, categories: [] },
    };
  }
  return { state, version: "0.1.4" };
};

describe("DesktopUpdateTag", () => {
  it("owns its update tag styles while remaining reachable from the shell manifest", () => {
    const shellCss = readCssEntry(resolve(process.cwd(), "src/features/shell/WorkbenchShell.css"));
    const ownerCss = readCssEntry(
      resolve(process.cwd(), "src/features/shell/DesktopUpdateTag.css"),
    );

    expect(shellCss).toContain(".desktop-update-tag");
    expect(ownerCss).toContain(".desktop-update-tag");
  });

  it("does not render while idle", () => {
    const { container } = render(
      <DesktopUpdateTag onCheck={vi.fn()} onPrepareInstall={vi.fn()} update={update("idle")} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("uses the only approved labels and dispatches each state once", () => {
    const onCheck = vi.fn();
    const onDownload = vi.fn();
    const onPrepareInstall = vi.fn();
    const { container, rerender } = render(
      <DesktopUpdateTag
        onCheck={onCheck}
        onPrepareInstall={onPrepareInstall}
        update={update("available")}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "更新" }));
    expect(onCheck).toHaveBeenCalledOnce();
    expect(onDownload).not.toHaveBeenCalled();

    rerender(
      <DesktopUpdateTag
        onCheck={onCheck}
        onPrepareInstall={onPrepareInstall}
        update={update("downloading", 42)}
      />,
    );
    expect(screen.getByRole("button", { name: "更新中 42%" })).toBeDisabled();

    rerender(
      <DesktopUpdateTag
        onCheck={onCheck}
        onPrepareInstall={onPrepareInstall}
        update={update("ready", 100)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重启更新" }));
    expect(onPrepareInstall).toHaveBeenCalledOnce();

    rerender(
      <DesktopUpdateTag
        onCheck={onCheck}
        onPrepareInstall={onPrepareInstall}
        update={update("failed")}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(onCheck).toHaveBeenCalledOnce();
  });

  it("offers deferred update without cancelling active work", () => {
    render(
      <DesktopUpdateTag
        installDeferred
        onCheck={vi.fn()}
        onPrepareInstall={vi.fn()}
        update={update("ready", 100)}
      />,
    );
    expect(screen.getByRole("button", { name: "重启更新" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "稍后" })).not.toBeInTheDocument();
  });

  it("offers no command while install handoff is unknown", () => {
    const onCheck = vi.fn();
    const onPrepareInstall = vi.fn();
    render(
      <DesktopUpdateTag
        onCheck={onCheck}
        onPrepareInstall={onPrepareInstall}
        update={update("handoffUnknown")}
      />,
    );

    expect(screen.getByRole("button", { name: "正在退出" })).toBeDisabled();
    expect(onCheck).not.toHaveBeenCalled();
    expect(onPrepareInstall).not.toHaveBeenCalled();
  });
});
