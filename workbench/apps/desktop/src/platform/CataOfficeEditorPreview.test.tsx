import { act, cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useOverlayOcclusionRegistration } from "../ui/overlay/overlay-occlusion-presence";
import { CataOfficeEditorPreview } from "./CataOfficeEditorPreview";

let resizeCallback: ResizeObserverCallback | null = null;
let observedResizeTargets: Element[] = [];
let observedMutationTargets: Element[] = [];
let mutationObservers: Array<{
  callback: MutationCallback;
  observations: Array<{
    options?: MutationObserverInit;
    target: Element;
  }>;
}> = [];

class ResizeObserverStub {
  observe = vi.fn((target: Element) => {
    observedResizeTargets.push(target);
  });
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    resizeCallback = callback;
  }
}

class MutationObserverStub {
  #entry: {
    callback: MutationCallback;
    observations: Array<{
      options?: MutationObserverInit;
      target: Element;
    }>;
  };

  observe = vi.fn((target: Element, options?: MutationObserverInit) => {
    observedMutationTargets.push(target);
    this.#entry.observations.push({ options, target });
  });
  disconnect = vi.fn();

  constructor(callback: MutationCallback) {
    this.#entry = { callback, observations: [] };
    mutationObservers.push(this.#entry);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function OverlayOccluder({ active }: { active: boolean }) {
  useOverlayOcclusionRegistration(active);
  return null;
}

beforeEach(() => {
  resizeCallback = null;
  observedResizeTargets = [];
  observedMutationTargets = [];
  mutationObservers = [];
  // The geometry fixtures deliberately exercise a wide Workbench pane. JSDOM
  // defaults to a 1024px viewport, which would make those otherwise valid
  // rectangles look off-screen once native bounds are correctly clipped.
  vi.stubGlobal("innerWidth", 2_000);
  vi.stubGlobal("innerHeight", 1_200);
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal("MutationObserver", MutationObserverStub);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 320,
    y: 80,
    top: 80,
    right: 1120,
    bottom: 680,
    left: 320,
    width: 800,
    height: 600,
    toJSON: () => ({}),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("CataOfficeEditorPreview", () => {
  it("reports an unavailable desktop host without installing layout observers", () => {
    vi.stubGlobal("catalystDesktop", undefined);
    const onFailure = vi.fn();
    render(<CataOfficeEditorPreview path="/workspace/one.docx" onFailure={onFailure} />);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(
      new Error("Cata Office editor host is unavailable"),
    );
    expect(observedResizeTargets).toEqual([]);
    expect(observedMutationTargets).toEqual([]);
  });

  it.each([
    ["show", "throw"],
    ["show", "reject"],
    ["resize", "throw"],
    ["resize", "reject"],
    ["hide", "throw"],
    ["hide", "reject"],
  ] as const)("reports a %s %s and resumes visibility synchronization", async (operation, failureKind) => {
    const error = new Error("native visibility failed");
    const cataOffice = {
      open: vi.fn(async () => ({ id: "lease-current" })),
      show: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      close: vi.fn(async () => true),
    };
    cataOffice[operation].mockImplementationOnce((): Promise<never> => {
      if (failureKind === "throw") throw error;
      return Promise.reject(error);
    });
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const onFailure = vi.fn();
    const view = render(
      <CataOfficeEditorPreview path="/workspace/one.docx" onFailure={onFailure} />,
    );
    await act(async () => {});

    if (operation === "resize") {
      vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({
        x: 520, y: 80, top: 80, right: 1320, bottom: 680,
        left: 520, width: 800, height: 600, toJSON: () => ({}),
      });
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
    } else if (operation === "hide") {
      view.rerender(
        <CataOfficeEditorPreview active={false} path="/workspace/one.docx" onFailure={onFailure} />,
      );
      await act(async () => {});
    }
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(error);

    if (operation === "hide") {
      view.rerender(
        <CataOfficeEditorPreview path="/workspace/one.docx" onFailure={onFailure} />,
      );
    } else {
      window.dispatchEvent(new Event("resize"));
    }
    await act(async () => {});
    expect(cataOffice.show).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it.each(["throw", "reject"] as const)("still closes the lease when unmount hide fails with %s", async (failureKind) => {
    const error = new Error("native hide failed");
    const cataOffice = {
      open: vi.fn(async () => ({ id: "lease-current" })),
      show: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      hide: vi.fn(() => {
        if (failureKind === "throw") throw error;
        return Promise.reject(error);
      }),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const onFailure = vi.fn();
    const view = render(
      <CataOfficeEditorPreview path="/workspace/one.docx" onFailure={onFailure} />,
    );
    await act(async () => {});

    expect(() => view.unmount()).not.toThrow();
    expect(cataOffice.hide).toHaveBeenCalledWith("lease-current");
    await act(async () => {});
    expect(cataOffice.close).toHaveBeenCalledExactlyOnceWith("lease-current", { retainOnCancel: true });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("clips the native editor to its owning docked panel", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const panel = this.hasAttribute("data-catalyst-docked-side-panel");
        const left = panel ? 600 : 580;
        const top = panel ? 30 : 62;
        const width = panel ? 300 : 500;
        const height = panel ? 700 : 600;
        return {
          x: left,
          y: top,
          top,
          right: left + width,
          bottom: top + height,
          left,
          width,
          height,
          toJSON: () => ({}),
        };
      },
    );
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });

    render(
      <aside data-catalyst-docked-side-panel="">
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={vi.fn()}
        />
      </aside>,
    );

    await waitFor(() =>
      expect(cataOffice.show).toHaveBeenLastCalledWith("lease-current", {
        x: 600,
        y: 62,
        width: 300,
        height: 600,
      }),
    );
  });

  it("repositions and resizes the editor with its host after a window resize", async () => {
    let rect = {
      x: 320,
      y: 80,
      top: 80,
      right: 1120,
      bottom: 680,
      left: 320,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => rect,
    );
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });

    render(
      <CataOfficeEditorPreview
        path="C:\\workspace\\one.docx"
        onFailure={vi.fn()}
      />,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    rect = { ...rect, x: 520, left: 520, right: 1520, width: 1000 };
    window.dispatchEvent(new Event("resize"));

    await waitFor(() =>
      expect(cataOffice.resize).toHaveBeenLastCalledWith("lease-current", {
        x: 520,
        y: 80,
        width: 1000,
        height: 600,
      }),
    );
    expect(cataOffice.show).toHaveBeenCalledTimes(1);
  });

  it("serializes an in-flight native resize and applies the latest host rectangle", async () => {
    let rect = {
      x: 320,
      y: 80,
      top: 80,
      right: 1120,
      bottom: 680,
      left: 320,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => rect,
    );
    const firstShow = deferred<void>();
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi
        .fn()
        .mockImplementationOnce(() => firstShow.promise)
        .mockImplementation(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });

    render(
      <CataOfficeEditorPreview
        path="C:\\workspace\\one.docx"
        onFailure={vi.fn()}
      />,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    rect = { ...rect, x: 680, left: 680, right: 1_680, width: 1_000 };
    window.dispatchEvent(new Event("resize"));
    expect(cataOffice.show).toHaveBeenCalledTimes(1);

    await act(async () => firstShow.resolve());
    await waitFor(() =>
      expect(cataOffice.resize).toHaveBeenLastCalledWith("lease-current", {
        x: 680,
        y: 80,
        width: 1_000,
        height: 600,
      }),
    );
    expect(cataOffice.show).toHaveBeenCalledTimes(1);
  });

  it("hides instead of leaving a stale native view when the preview collapses", async () => {
    let rect = {
      x: 320,
      y: 80,
      top: 80,
      right: 1120,
      bottom: 680,
      left: 320,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => rect,
    );
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });

    render(
      <CataOfficeEditorPreview
        path="C:\\workspace\\one.docx"
        onFailure={vi.fn()}
      />,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    rect = { ...rect, right: 360, width: 40 };
    window.dispatchEvent(new Event("resize"));

    await waitFor(() =>
      expect(cataOffice.hide).toHaveBeenCalledWith("lease-current"),
    );
    expect(cataOffice.show).toHaveBeenCalledTimes(1);
  });

  it("keeps the native lease when its parent refreshes the failure callback", async () => {
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const view = render(
      <CataOfficeEditorPreview
        path="C:\\workspace\\one.docx"
        onFailure={vi.fn()}
      />,
    );
    await waitFor(() => expect(cataOffice.open).toHaveBeenCalledTimes(1));

    view.rerender(
      <CataOfficeEditorPreview
        path="C:\\workspace\\one.docx"
        onFailure={vi.fn()}
      />,
    );

    expect(cataOffice.open).toHaveBeenCalledTimes(1);
    expect(cataOffice.close).not.toHaveBeenCalled();
  });

  it("hides while a Workbench overlay owns the input plane and restores afterward", async () => {
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const view = render(
      <>
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={vi.fn()}
        />
        <OverlayOccluder active={false} />
      </>,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    view.rerender(
      <>
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={vi.fn()}
        />
        <OverlayOccluder active />
      </>,
    );
    await waitFor(() =>
      expect(cataOffice.hide).toHaveBeenCalledWith("lease-current"),
    );

    view.rerender(
      <>
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={vi.fn()}
        />
        <OverlayOccluder active={false} />
      </>,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(2));
  });

  it("hides while an ancestor is visually obscured and restores when it returns", async () => {
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const workspace = (hidden: boolean) => (
      <div
        data-catalyst-native-surface-hidden={hidden ? "true" : undefined}
      >
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={vi.fn()}
        />
      </div>
    );
    const view = render(workspace(false));
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));
    const owningLayout = view.container.firstElementChild;
    if (!owningLayout) throw new Error("owning layout was not rendered");
    const layoutObserver = mutationObservers.find((observer) =>
      observer.observations.some(({ target }) => target === owningLayout),
    );
    if (!layoutObserver) throw new Error("owning layout is not observed");

    view.rerender(workspace(true));
    await act(async () => {
      layoutObserver.callback(
        [
          {
            attributeName: "data-catalyst-native-surface-hidden",
            target: owningLayout,
            type: "attributes",
          } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );
    });
    await waitFor(() =>
      expect(cataOffice.hide).toHaveBeenCalledWith("lease-current"),
    );

    view.rerender(workspace(false));
    await act(async () => {
      layoutObserver.callback(
        [
          {
            attributeName: "data-catalyst-native-surface-hidden",
            target: owningLayout,
            type: "attributes",
          } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );
    });
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(2));
  });

  it("repositions the editor when an ancestor layout change moves its host", async () => {
    let rect = {
      x: 320,
      y: 80,
      top: 80,
      right: 1120,
      bottom: 680,
      left: 320,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("cata-office-editor-preview")
          ? rect
          : {
              x: 0,
              y: 0,
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              width: 0,
              height: 0,
              toJSON: () => ({}),
            };
      },
    );
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });

    const { container } = render(
      <div data-testid="layout-ancestor">
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={vi.fn()}
        />
      </div>,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    const host = container.querySelector(".cata-office-editor-preview");
    const layoutAncestor = host?.parentElement;
    if (!layoutAncestor) throw new Error("layout ancestor was not rendered");
    expect(observedResizeTargets).toContain(layoutAncestor);

    // Closing the file tree changes the host's position, not its dimensions.
    rect = { ...rect, x: 520, left: 520, right: 1320 };
    await act(async () => {
      resizeCallback?.(
        [{ target: layoutAncestor } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    await waitFor(() =>
      expect(cataOffice.resize).toHaveBeenLastCalledWith("lease-current", {
        x: 520,
        y: 80,
        width: 800,
        height: 600,
      }),
    );
    expect(cataOffice.show).toHaveBeenCalledTimes(1);
  });

  it("repositions the editor when a sibling file tree is removed", async () => {
    let rect = {
      x: 760,
      y: 80,
      top: 80,
      right: 1560,
      bottom: 680,
      left: 760,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("cata-office-editor-preview")
          ? rect
          : {
              x: 0,
              y: 0,
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              width: 0,
              height: 0,
              toJSON: () => ({}),
            };
      },
    );
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const onFailure = vi.fn();
    const workspace = (showFileTree: boolean) => (
      <div data-testid="workspace-layout">
        <div data-testid="working-region">
          <CataOfficeEditorPreview
            path="C:\\workspace\\one.docx"
            onFailure={onFailure}
          />
        </div>
        {showFileTree ? <aside data-testid="file-tree" /> : null}
      </div>
    );

    const { container, rerender } = render(workspace(true));
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    const workspaceLayout = container.querySelector(
      "[data-testid=workspace-layout]",
    );
    if (!workspaceLayout) throw new Error("workspace layout was not rendered");
    expect(observedMutationTargets).toContain(workspaceLayout);
    const layoutObserver = mutationObservers.find((observer) =>
      observer.observations.some(({ target }) => target === workspaceLayout),
    );
    if (!layoutObserver) throw new Error("workspace layout is not observed");
    expect(
      layoutObserver.observations.find(
        ({ target }) => target === workspaceLayout,
      )?.options,
    ).toMatchObject({
      attributeFilter: [
        "class",
        "hidden",
        "style",
        "data-catalyst-native-surface-hidden",
      ],
      attributes: true,
      childList: true,
      subtree: false,
    });

    // The explorer closes by unmounting its sibling. The native BrowserView
    // must follow the host even though the host's own dimensions are unchanged.
    rect = { ...rect, x: 1040, left: 1040, right: 1840 };
    rerender(workspace(false));
    expect(container.querySelector("[data-testid=file-tree]")).toBeNull();
    await act(async () => {
      layoutObserver.callback(
        [
          {
            target: workspaceLayout,
            type: "childList",
          } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );
    });

    await waitFor(() =>
      expect(cataOffice.resize).toHaveBeenLastCalledWith("lease-current", {
        x: 1040,
        y: 80,
        width: 800,
        height: 600,
      }),
    );
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("does not resend unchanged bounds for ancestor layout notifications", async () => {
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const onFailure = vi.fn();

    const { container } = render(
      <div data-testid="workspace-layout">
        <div data-testid="working-region">
          <CataOfficeEditorPreview
            path="C:\\workspace\\one.docx"
            onFailure={onFailure}
          />
        </div>
        <aside data-testid="file-tree" />
      </div>,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    const workspaceLayout = container.querySelector(
      "[data-testid=workspace-layout]",
    );
    if (!workspaceLayout) throw new Error("workspace layout was not rendered");
    const layoutObserver = mutationObservers.find((observer) =>
      observer.observations.some(({ target }) => target === workspaceLayout),
    );
    if (!layoutObserver) throw new Error("workspace layout is not observed");

    await act(async () => {
      layoutObserver.callback(
        [
          {
            target: workspaceLayout,
            type: "childList",
          } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );
    });

    expect(cataOffice.show).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("hides the native view before a guarded close during unmount", async () => {
    const hidden = deferred<boolean>();
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(() => hidden.promise),
      resize: vi.fn(async () => undefined),
      // Simulate a dirty document whose close guard asks the user to stay.
      // It still must never leave its BrowserView over a disposed React host.
      close: vi.fn(async () => false),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });

    const view = render(
      <CataOfficeEditorPreview
        path="C:\\workspace\\one.docx"
        onFailure={vi.fn()}
      />,
    );
    await waitFor(() => expect(cataOffice.show).toHaveBeenCalledTimes(1));

    view.unmount();
    expect(cataOffice.hide).toHaveBeenCalledWith("lease-current");
    expect(cataOffice.close).not.toHaveBeenCalled();

    await act(async () => hidden.resolve(true));
    await waitFor(() =>
      expect(cataOffice.close).toHaveBeenCalledWith("lease-current", {
        retainOnCancel: true,
      }),
    );
  });

  it("closes only the stale StrictMode lease when its open resolves last", async () => {
    const stale =
      deferred<
        Awaited<
          ReturnType<
            NonNullable<Window["catalystDesktop"]>["cataOffice"]["open"]
          >
        >
      >();
    const current =
      deferred<
        Awaited<
          ReturnType<
            NonNullable<Window["catalystDesktop"]>["cataOffice"]["open"]
          >
        >
      >();
    const cataOffice = {
      open: vi
        .fn()
        .mockImplementationOnce(() => stale.promise)
        .mockImplementationOnce(() => current.promise),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const onFailure = vi.fn();

    render(
      <StrictMode>
        <CataOfficeEditorPreview
          path="C:\\workspace\\one.docx"
          onFailure={onFailure}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(cataOffice.open).toHaveBeenCalledTimes(2));

    await act(async () =>
      current.resolve({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document",
        webContentsId: 1,
      }),
    );
    resizeCallback?.([], {} as ResizeObserver);
    await waitFor(() =>
      expect(cataOffice.show).toHaveBeenCalledWith("lease-current", {
        x: 320,
        y: 80,
        width: 800,
        height: 600,
      }),
    );

    await act(async () =>
      stale.resolve({
        id: "lease-stale",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document",
        webContentsId: 1,
      }),
    );
    await waitFor(() =>
      expect(cataOffice.close).toHaveBeenCalledWith("lease-stale"),
    );
    expect(cataOffice.close).not.toHaveBeenCalledWith("lease-current");
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("hides an inactive editor without closing it and publishes its guarded close", async () => {
    const cataOffice = {
      open: vi.fn(async () => ({
        id: "lease-current",
        fileId: "file-one",
        rendererId: "renderer-one",
        kind: "document" as const,
        webContentsId: 1,
      })),
      show: vi.fn(async () => undefined),
      hide: vi.fn(async () => true),
      resize: vi.fn(async () => undefined),
      close: vi.fn(async () => true),
      closeMany: vi.fn(async () => true),
      requestClose: vi.fn(async () => true),
    };
    vi.stubGlobal("catalystDesktop", { cataOffice });
    const onCloseRequestChange = vi.fn();
    const onFailure = vi.fn();
    const { rerender } = render(
      <CataOfficeEditorPreview
        onCloseRequestChange={onCloseRequestChange}
        onFailure={onFailure}
        path="C:\\workspace\\one.docx"
      />,
    );

    await waitFor(() =>
      expect(onCloseRequestChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ leaseId: "lease-current" }),
      ),
    );
    const requestClose = onCloseRequestChange.mock.calls.at(-1)?.[0] as
      | { closeMany(leaseIds: readonly string[]): Promise<boolean>; leaseId: string }
      | undefined;
    expect(requestClose?.leaseId).toBe("lease-current");
    await expect(requestClose?.closeMany(["lease-current"])).resolves.toBe(true);
    expect(cataOffice.closeMany).toHaveBeenCalledWith(["lease-current"]);

    rerender(
      <CataOfficeEditorPreview
        active={false}
        onCloseRequestChange={onCloseRequestChange}
        onFailure={onFailure}
        path="C:\\workspace\\one.docx"
      />,
    );
    await waitFor(() =>
      expect(cataOffice.hide).toHaveBeenCalledWith("lease-current"),
    );
    expect(cataOffice.close).not.toHaveBeenCalledWith("lease-current");

    rerender(
      <CataOfficeEditorPreview
        active
        onCloseRequestChange={onCloseRequestChange}
        onFailure={onFailure}
        path="C:\\workspace\\one.docx"
      />,
    );
    await waitFor(() =>
      expect(cataOffice.show).toHaveBeenLastCalledWith("lease-current", {
        x: 320,
        y: 80,
        width: 800,
        height: 600,
      }),
    );
    expect(onFailure).not.toHaveBeenCalled();
  });
});


it("rebinds the preview lease when its refresh context changes", async () => {
  const cataOffice = {
    open: vi.fn(async () => ({ id: "lease-current" })),
    show: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    hide: vi.fn(async () => true),
    close: vi.fn(async () => false),
  };
  vi.stubGlobal("catalystDesktop", { cataOffice });
  const view = render(<CataOfficeEditorPreview path="/workspace/one.docx" refreshContext="old" onFailure={vi.fn()} />);
  await act(async () => {});
  expect(cataOffice.open).toHaveBeenLastCalledWith("/workspace/one.docx", undefined, "old");
  view.rerender(<CataOfficeEditorPreview path="/workspace/one.docx" refreshContext="new" onFailure={vi.fn()} />);
  await act(async () => {});
  expect(cataOffice.close).toHaveBeenCalledWith("lease-current", { retainOnCancel: true });
  expect(cataOffice.open).toHaveBeenLastCalledWith("/workspace/one.docx", undefined, "new");
});
