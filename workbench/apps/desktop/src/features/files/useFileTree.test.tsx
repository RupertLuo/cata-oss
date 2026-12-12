import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileRootDescriptor } from "../../local-backend/contracts";
import { useFileTree, type FileTreeOptions } from "./useFileTree";

afterEach(cleanup);

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function options(id: string, revision: number, onLoadPage: FileTreeOptions["onLoadPage"]): FileTreeOptions {
  const root: FileRootDescriptor = {
    key: `thread:${id}`, kind: "taskWorkspace", label: id,
    target: { type: "threadWorkspace", threadId: id }, displayPath: `/tasks/${id}`,
  };
  return {
    active: true, pageSize: 100, onLoadPage, root,
    pages: { "": { rootKey: root.key, directory: "", entries: [], newEntries: [], nextOffset: null, revision: "same-page" } },
    invalidation: { rootKey: root.key, revision, changedPaths: [], fullRescan: true },
  };
}

describe("useFileTree refresh lifecycle", () => {
  it("loads restored expanded directories after a recovered root page arrives", async () => {
    const load = vi.fn(async () => undefined);
    const props = options("a", 1, load);
    const refresh = vi.fn(async () => undefined);
    props.onRefreshDirectory = refresh;
    props.invalidation = undefined;
    props.pages = {};
    props.viewState = { expanded: new Set(["", "docs"]), loadedCounts: { docs: 250 } };
    const { rerender } = renderHook(useFileTree, { initialProps: props });
    await act(async () => {});
    const rootPage = options("a", 1, load).pages[""];
    rerender({ ...props, pages: { "": { ...rootPage, entries: [{
      rootKey: props.root.key, relativePath: "docs", name: "docs", kind: "directory", size: 0, modifiedAt: 0,
    }] } } });
    await act(async () => {});
    expect(refresh).toHaveBeenCalledWith(props.root.target, "docs", 250, 100, expect.any(AbortSignal));
  });
  it("preserves the loaded range when an expanded directory is renamed", async () => {
    const load = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);
    const props = options("a", 1, load);
    props.invalidation = undefined;
    props.onRefreshDirectory = refresh;
    props.viewState = { expanded: new Set(["", "docs"]) };
    props.pages[""].entries = [{ rootKey: props.root.key, relativePath: "docs", name: "docs", kind: "directory", size: 0, modifiedAt: 0 }];
    props.pages.docs = { ...props.pages[""], directory: "docs", entries: Array.from({ length: 250 }, (_, index) => ({
      rootKey: props.root.key, relativePath: `docs/${index}.txt`, name: `${index}.txt`, kind: "file", size: 0, modifiedAt: 0,
    })) };
    const { result } = renderHook(useFileTree, { initialProps: props });
    act(() => result.current.retargetDirectory("docs", "refs"));
    await act(async () => {});
    expect(refresh).toHaveBeenCalledWith(props.root.target, "refs", 250, 100, expect.any(AbortSignal));
  });
  it.each([false, true])("retains renamed collapsed ranges across remounts with parent expanded=%s", async (parentExpanded) => {
    const refresh = vi.fn(async () => undefined);
    const props = options("a", 1, vi.fn());
    props.invalidation = undefined;
    props.onRefreshDirectory = refresh;
    props.viewState = { expanded: new Set(parentExpanded ? ["", "docs"] : [""]) };
    const entry = (path: string, kind: "file" | "directory" = "file") => ({
      rootKey: props.root.key, relativePath: path, name: path.split("/").at(-1)!, kind, size: 0, modifiedAt: 0,
    });
    const rootPage = props.pages[""];
    props.pages = {
      "": { ...rootPage, entries: [entry("docs", "directory")] },
      docs: { ...rootPage, directory: "docs", entries: [entry("docs/nested", "directory"),
        ...Array.from({ length: 249 }, (_, index) => entry(`docs/${index}.txt`))] },
      "docs/nested": { ...rootPage, directory: "docs/nested", entries:
        Array.from({ length: 350 }, (_, index) => entry(`docs/nested/${index}.txt`)) },
    };
    const hook = renderHook(useFileTree, { initialProps: props });
    act(() => hook.result.current.retargetDirectory("docs", "refs"));
    await act(async () => {});
    const recovered = { ...props, pages: {
      "": { ...rootPage, entries: [entry("refs", "directory")] },
      ...(parentExpanded ? { refs: { ...rootPage, directory: "refs", entries: [entry("refs/nested", "directory")] } } : {}),
    } };
    hook.rerender(recovered);
    hook.unmount();
    refresh.mockClear();

    const reopened = renderHook(useFileTree, { initialProps: recovered });
    act(() => reopened.result.current.toggle(parentExpanded ? "refs/nested" : "refs"));
    await act(async () => {});
    expect(refresh).toHaveBeenCalledWith(props.root.target,
      parentExpanded ? "refs/nested" : "refs", parentExpanded ? 350 : 250, 100, expect.any(AbortSignal));
  });
  it("defers hidden invalidations and stops queued reads until the tree returns", async () => {
    const first = deferred();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    const { rerender } = renderHook(useFileTree, { initialProps: { ...options("a", 1, load), active: false } });
    expect(load).not.toHaveBeenCalled();
    rerender(options("a", 1, load));
    expect(load).toHaveBeenCalledTimes(1);
    rerender({ ...options("a", 2, load), active: false });
    await act(async () => { first.resolve(); });
    expect(load).toHaveBeenCalledTimes(1);
    rerender(options("a", 2, load));
    await act(async () => {});
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("coalesces newer invalidations during a pending request into one follow-up", async () => {
    const first = deferred();
    const followUp = deferred();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(followUp.promise);
    const { result, rerender } = renderHook(useFileTree, { initialProps: options("a", 1, load) });
    rerender(options("a", 2, load));
    rerender(options("a", 3, load));
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.stale.has("")).toBe(true);
    expect(result.current.loading.has("")).toBe(true);
    await act(async () => { followUp.resolve(); });
    expect(result.current.stale.size).toBe(0);
    expect(result.current.loading.size).toBe(0);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("finishes a full rescan when the page content revision is unchanged", async () => {
    const request = deferred();
    const load = vi.fn(() => request.promise);
    const { result } = renderHook(useFileTree, { initialProps: options("a", 1, load) });
    expect(result.current.stale.has("")).toBe(true);
    await act(async () => { request.resolve(); });
    expect(result.current.stale.size).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each(["resolve", "reject"])("ignores an old root's late %s after switching roots", async (outcome) => {
    const old = deferred();
    const current = deferred();
    const load = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const { result, rerender } = renderHook(useFileTree, { initialProps: options("a", 1, load) });
    rerender(options("b", 1, load));
    await act(async () => {
      if (outcome === "resolve") old.resolve();
      else old.reject(new Error("old root failed"));
    });
    expect(result.current.loading.has("")).toBe(true);
    expect(result.current.stale.has("")).toBe(true);
    expect(result.current.errors).toEqual({});
    await act(async () => { current.resolve(); });
  });

  it("reports a failed refresh without automatically retrying queued invalidations", async () => {
    const first = deferred();
    const retry = deferred();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    const { result, rerender } = renderHook(useFileTree, { initialProps: options("a", 1, load) });
    rerender(options("a", 2, load));
    await act(async () => { first.reject(new Error("offline")); });
    expect(result.current.errors[""]).toBe(true);
    expect(result.current.stale.size).toBe(0);
    expect(result.current.loading.size).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
    act(() => { result.current.load("", 0, true); });
    await act(async () => { retry.resolve(); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.current.errors).toEqual({});
  });
});
