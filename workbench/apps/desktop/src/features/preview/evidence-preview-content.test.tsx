import { createHash, webcrypto } from "node:crypto";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDocumentPreviewContent } from "./useDocumentPreviewContent";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openSnapshot(extension: string, changed = false) {
  const content = "Metric,Value\nProfit,12\n";
  const digest = createHash("sha256").update(content).digest("hex");
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("catalystDesktop", {
    cataOffice: { readOnlyPreviewV1: true },
    readFileBytes: vi.fn(async () => ({
      status: "ok",
      name: `source.${extension}`,
      base64: Buffer.from(
        changed ? "Metric,Value\nProfit,99\n" : content,
      ).toString("base64"),
    })),
  });
  return renderHook(() =>
    useDocumentPreviewContent({
      target: {
        path: `/synthetic/source.${extension}`,
        name: `source.${extension}`,
        evidence: { title: "Cited source", digest },
      },
      onLoadStart: () => {},
    }),
  );
}

it("rejects changed source bytes before displaying their values", async () => {
  const { result } = openSnapshot("txt", true);
  await waitFor(() => expect(result.current.state.status).toBe("error"));
  expect(result.current.state).toMatchObject({
    failure: { code: "source_snapshot_integrity_failed" },
  });
});

it.each(["csv", "xlsx", "docx", "pptx", "tsv", "xls", "xlsm"])(
  "routes cited %s to Office where Main verifies the original bytes",
  async (extension) => {
    const { result } = openSnapshot(extension);
    await waitFor(() =>
      expect(result.current.state.status).toBe("cata-office"),
    );
    expect(window.catalystDesktop?.readFileBytes).not.toHaveBeenCalled();
  },
);

it("fails closed with an older Office host", async () => {
  vi.stubGlobal("catalystDesktop", { cataOffice: {} });
  const view = renderHook(() =>
    useDocumentPreviewContent({
      target: {
        path: "/source.xlsx",
        name: "source",
        evidence: { title: "Source", digest: "a".repeat(64) },
      },
      onLoadStart: () => {},
    }),
  );
  await waitFor(() => expect(view.result.current.state.status).toBe("error"));
});
