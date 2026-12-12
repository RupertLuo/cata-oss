import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readTransferSource,
  readTransferStationItem,
  TRANSFER_SOURCE_MIME,
  TRANSFER_STATION_ITEM_MIME,
  writeTransferSource,
  writeTransferStationItem,
} from "./transfer-station-drag";

class DataTransferStub {
  effectAllowed = "uninitialized";
  readonly values = new Map<string, string>();
  readonly setDragImage = vi.fn();
  get types(): string[] {
    return [...this.values.keys()];
  }
  getData(type: string): string {
    return this.values.get(type) ?? "";
  }
  setData(type: string, value: string): void {
    this.values.set(type, value);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll(".catalyst-transfer-drag-preview")
    .forEach((element) => element.remove());
});

describe("Transfer Station drag protocol", () => {
  it("round-trips every bounded versioned source kind", () => {
    const reportId = `rh_${"a".repeat(64)}`;
    const sources = [
      { kind: "wechat", articleId: "wechat-1", canonicalUrl: "https://mp.weixin.qq.com/s/1" },
      { kind: "rss", articleId: "rss-1", canonicalUrl: "https://example.com/1" },
      { kind: "followedCompany", unifiedSocialCreditCode: "91310000677833266F" },
      { kind: "brokerReport", reportId },
      { kind: "file", absolutePath: "/tmp/report.pdf" },
    ] as const;
    for (const source of sources) {
      const transfer = new DataTransferStub();
      writeTransferSource(transfer as unknown as DataTransfer, source);
      expect(transfer.effectAllowed).toBe("copy");
      expect(readTransferSource(transfer as unknown as DataTransfer)).toEqual(source);
      expect(JSON.parse(transfer.getData(TRANSFER_SOURCE_MIME))).toEqual({
        version: 1,
        source,
      });
    }
  });

  it("round-trips station item IDs and rejects malformed payloads", () => {
    const transfer = new DataTransferStub();
    writeTransferStationItem(transfer as unknown as DataTransfer, "transfer_1");
    expect(readTransferStationItem(transfer as unknown as DataTransfer)).toEqual({
      version: 1,
      itemId: "transfer_1",
    });
    expect(transfer.values.has(TRANSFER_STATION_ITEM_MIME)).toBe(true);

    for (const value of [
      "{",
      JSON.stringify({ version: 2, itemId: "transfer_1" }),
      JSON.stringify({ version: 1, itemId: "" }),
    ]) {
      transfer.values.set(TRANSFER_STATION_ITEM_MIME, value);
      expect(readTransferStationItem(transfer as unknown as DataTransfer)).toBeNull();
    }
  });

  it("rejects invalid URL and relative-file source payloads", () => {
    const transfer = new DataTransferStub();
    for (const source of [
      { kind: "rss", articleId: "rss-1", canonicalUrl: "file:///tmp/a" },
      { kind: "file", absolutePath: "relative.pdf" },
      { kind: "unknown", id: "x" },
    ]) {
      transfer.values.set(
        TRANSFER_SOURCE_MIME,
        JSON.stringify({ version: 1, source }),
      );
      expect(readTransferSource(transfer as unknown as DataTransfer)).toBeNull();
    }
  });

  it("uses a compact temporary native drag preview", () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const transfer = new DataTransferStub();

    writeTransferSource(
      transfer as unknown as DataTransfer,
      { kind: "brokerReport", reportId: `rh_${"a".repeat(64)}` },
      { title: "行业研报", sourceLabel: "研报" },
    );

    expect(transfer.setDragImage).toHaveBeenCalledTimes(1);
    const [preview, offsetX, offsetY] = transfer.setDragImage.mock.calls[0]!;
    expect(preview).toHaveClass("catalyst-transfer-drag-preview");
    expect(preview).toHaveTextContent("行业研报");
    expect(preview).toHaveTextContent("研报");
    expect([offsetX, offsetY]).toEqual([18, 18]);
    expect(document.body).toContainElement(preview);

    frames[0]!(0);
    expect(document.body).not.toContainElement(preview);
  });
});
