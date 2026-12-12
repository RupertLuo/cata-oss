import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type ReactNode } from "react";

import type { TurnAttachment } from "../../local-backend/contracts";
import { clearConversationThumbnailCache } from "./conversation-image-loader";
import { useConversationImage } from "./useConversationImage";

describe("useConversationImage", () => {
  const inspectFull = vi.fn<(path: string) => Promise<TurnAttachment | null>>();
  const inspectThumbnail = vi.fn();
  const record = vi.fn(async () => true);

  beforeEach(() => {
    clearConversationThumbnailCache();
    inspectFull.mockReset();
    inspectThumbnail.mockReset();
    record.mockClear();
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: {
        inspectConversationImageThumbnail: inspectThumbnail,
        inspectTurnAttachment: inspectFull,
        diagnostics: { record },
      },
    });
  });

  it("records one shared rejection under StrictMode effect replay", async () => {
    inspectThumbnail.mockRejectedValue(new Error("thumbnail decode failed"));

    const { result } = renderHook(
      () => useConversationImage("/images/chart.png"),
      { wrapper: ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode> },
    );

    await waitFor(() => expect(result.current.thumbnail.status).toBe("unavailable"));
    await waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    expect(inspectThumbnail).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      operation: "conversation-image.thumbnail",
    }));
  });

  it("records one normalized primitive rejection across two consumers", async () => {
    inspectThumbnail.mockRejectedValue("thumbnail decoder returned primitive failure");

    const first = renderHook(() => useConversationImage("/images/shared.png"));
    const second = renderHook(() => useConversationImage("/images/shared.png"));

    await waitFor(() => expect(first.result.current.thumbnail.status).toBe("unavailable"));
    await waitFor(() => expect(second.result.current.thumbnail.status).toBe("unavailable"));
    await waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    expect(inspectThumbnail).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      code: "conversation_image_thumbnail_failed",
      operation: "conversation-image.thumbnail",
      diagnostic: expect.objectContaining({
        rawMessage: "thumbnail decoder returned primitive failure",
      }),
    }));
  });

  afterEach(() => clearConversationThumbnailCache());

  it("loads only a thumbnail on mount and defers the full image to an explicit action", async () => {
    inspectThumbnail.mockResolvedValue({
      height: 288,
      modifiedAtMs: 10,
      name: "chart.png",
      path: "/images/chart.png",
      previewUrl: "data:image/png;base64,dGh1bWI=",
      width: 512,
    });
    inspectFull.mockResolvedValue({
      kind: "image",
      name: "chart.png",
      path: "/images/chart.png",
      previewUrl: "data:image/png;base64,ZnVsbA==",
    });

    const { result } = renderHook(() => useConversationImage("/images/chart.png"));

    await waitFor(() => expect(result.current.thumbnail.status).toBe("ready"));
    expect(inspectThumbnail).toHaveBeenCalledWith("/images/chart.png");
    expect(inspectFull).not.toHaveBeenCalled();

    const full: TurnAttachment | null = await result.current.loadFull();
    expect(full?.previewUrl).toBe("data:image/png;base64,ZnVsbA==");
    expect(inspectFull).toHaveBeenCalledWith("/images/chart.png");
  });

  it("ignores an obsolete thumbnail result after the path changes", async () => {
    let resolveOld!: (value: unknown) => void;
    inspectThumbnail
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({
        height: 100,
        modifiedAtMs: 20,
        name: "new.png",
        path: "/images/new.png",
        previewUrl: "data:image/png;base64,bmV3",
        width: 100,
      });
    const { result, rerender } = renderHook(
      ({ path }) => useConversationImage(path),
      { initialProps: { path: "/images/old.png" } },
    );

    rerender({ path: "/images/new.png" });
    await waitFor(() => expect(result.current.thumbnail.status).toBe("ready"));
    resolveOld({
      height: 100,
      modifiedAtMs: 10,
      name: "old.png",
      path: "/images/old.png",
      previewUrl: "data:image/png;base64,b2xk",
      width: 100,
    });
    await Promise.resolve();

    expect(result.current.thumbnail.status).toBe("ready");
    if (result.current.thumbnail.status === "ready") {
      expect(result.current.thumbnail.value.path).toBe("/images/new.png");
    }
  });
});
