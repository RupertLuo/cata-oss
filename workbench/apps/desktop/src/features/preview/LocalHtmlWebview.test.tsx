/**
 * Core preview lifecycle regression. Uses the actual DocumentPreview and local
 * HTML component with a synthetic path in jsdom; no file or guest is launched.
 * Trigger: HTML preview activation/lifecycle changes. Minimum command:
 * vitest run src/features/preview/LocalHtmlWebview.test.tsx
 * Proves guest DOM release and listener cleanup, not native Electron CPU usage.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DocumentPreview } from "./DocumentPreview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("releases a hidden HTML guest, recreates it on activation and cleans up on tab close", async () => {
  const target = {
    path: "/synthetic/interactive.html",
    name: "interactive.html",
  };
  const onOpenWithDefault = vi.fn();
  const component = (active: boolean, reloadKey = 0) => (
    <DocumentPreview
      active={active}
      reloadKey={reloadKey}
      target={target}
      onOpenWithDefault={onOpenWithDefault}
    />
  );
  const view = render(component(false));
  await waitFor(() =>
    expect(
      view.container.querySelector(".document-preview-webview"),
    ).not.toBeNull(),
  );
  expect(view.container.querySelector("webview")).toBeNull();

  view.rerender(component(true));
  const first = view.container.querySelector("webview")!;
  expect(first).not.toBeNull();
  expect(first).toHaveAttribute("src", "file:///synthetic/interactive.html");
  const removeFirst = vi.spyOn(first, "removeEventListener");
  const firstReload = vi.fn();
  Object.assign(first, { reload: firstReload });
  act(() => first.dispatchEvent(new Event("dom-ready")));

  view.rerender(component(false));
  expect(first.isConnected).toBe(false);
  expect(view.container.querySelector("webview")).toBeNull();
  expect(removeFirst).toHaveBeenCalledWith("dom-ready", expect.any(Function));
  expect(removeFirst).toHaveBeenCalledWith("did-fail-load", expect.any(Function));
  view.rerender(component(false, 1));
  expect(firstReload).not.toHaveBeenCalled();

  view.rerender(component(true, 1));
  const second = view.container.querySelector("webview")!;
  expect(second).not.toBe(first);
  expect(second).toHaveAttribute("src", "file:///synthetic/interactive.html");
  const removeSecond = vi.spyOn(second, "removeEventListener");
  view.unmount();
  expect(second.isConnected).toBe(false);
  expect(removeSecond).toHaveBeenCalledWith("dom-ready", expect.any(Function));
  expect(removeSecond).toHaveBeenCalledWith("did-fail-load", expect.any(Function));
  expect(onOpenWithDefault).not.toHaveBeenCalled();
});
