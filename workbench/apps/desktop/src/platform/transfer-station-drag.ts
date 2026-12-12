import type { TransferSourceRef } from "../local-backend/transfer-station";
import "./transfer-station-drag.css";

export const TRANSFER_SOURCE_MIME = "application/x-catalyst-transfer-source";
export const TRANSFER_STATION_ITEM_MIME =
  "application/x-catalyst-transfer-station-item";

const MAX_TRANSFER_PAYLOAD_CHARS = 16 * 1_024;

export interface TransferDragPreview {
  variant?: "capsule";
  sourceLabel: string;
  title: string;
}

export function writeTransferSource(
  dataTransfer: DataTransfer,
  source: TransferSourceRef,
  preview?: TransferDragPreview,
): void {
  if (!validSource(source)) throw new Error("transfer_source_invalid");
  write(dataTransfer, TRANSFER_SOURCE_MIME, { version: 1, source });
  if (preview) setTransferDragPreview(dataTransfer, preview);
}

export function readTransferSource(
  dataTransfer: DataTransfer,
): TransferSourceRef | null {
  const payload = read(dataTransfer, TRANSFER_SOURCE_MIME);
  if (!exact(payload, ["version", "source"]) || payload.version !== 1) return null;
  return validSource(payload.source) ? payload.source : null;
}

export function writeTransferStationItem(
  dataTransfer: DataTransfer,
  itemId: string,
): void {
  if (!validItemId(itemId)) throw new Error("transfer_station_item_invalid");
  write(dataTransfer, TRANSFER_STATION_ITEM_MIME, { version: 1, itemId });
}

export function readTransferStationItem(
  dataTransfer: DataTransfer,
): { version: 1; itemId: string } | null {
  const payload = read(dataTransfer, TRANSFER_STATION_ITEM_MIME);
  if (
    !exact(payload, ["version", "itemId"])
    || payload.version !== 1
    || !validItemId(payload.itemId)
  ) return null;
  return { version: 1, itemId: payload.itemId };
}

function write(dataTransfer: DataTransfer, mime: string, value: unknown): void {
  const payload = JSON.stringify(value);
  if (payload.length > MAX_TRANSFER_PAYLOAD_CHARS) {
    throw new Error("transfer_payload_too_large");
  }
  dataTransfer.effectAllowed = "copy";
  dataTransfer.setData(mime, payload);
}

export function setTransferDragPreview(
  dataTransfer: DataTransfer,
  preview: TransferDragPreview,
): void {
  if (
    typeof document === "undefined"
    || typeof window === "undefined"
    || typeof dataTransfer.setDragImage !== "function"
  ) return;

  const dragImage = document.createElement("div");
  dragImage.className = `catalyst-transfer-drag-preview${preview.variant === "capsule" ? " is-capsule" : ""}`;
  dragImage.setAttribute("aria-hidden", "true");
  if (preview.variant === "capsule") {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "1.8");
    icon.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z");
    icon.append(path);
    dragImage.append(icon);
  }

  const title = document.createElement("strong");
  title.textContent = preview.title;
  dragImage.append(title);

  if (preview.variant !== "capsule") {
    const source = document.createElement("small");
    source.textContent = preview.sourceLabel;
    dragImage.append(source);
  }

  document.body.append(dragImage);
  dataTransfer.setDragImage(dragImage, preview.variant === "capsule" ? 16 : 18, preview.variant === "capsule" ? 20 : 18);
  window.requestAnimationFrame(() => dragImage.remove());
}

function read(dataTransfer: DataTransfer, mime: string): Record<string, unknown> | null {
  if (!Array.from(dataTransfer.types).includes(mime)) return null;
  const raw = dataTransfer.getData(mime);
  if (!raw || raw.length > MAX_TRANSFER_PAYLOAD_CHARS) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

function validSource(value: unknown): value is TransferSourceRef {
  if (!record(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "wechat":
    case "rss":
      return exact(value, ["kind", "articleId", "canonicalUrl"])
        && validReference(value.articleId)
        && validUrl(value.canonicalUrl);
    case "followedCompany":
      return exact(value, ["kind", "unifiedSocialCreditCode"])
        && typeof value.unifiedSocialCreditCode === "string"
        && /^[0-9ABCDEFGHJKLMNPQRTUWXY]{18}$/u.test(
          value.unifiedSocialCreditCode,
        );
    case "brokerReport":
      return exact(value, ["kind", "reportId"])
        && typeof value.reportId === "string"
        && /^rh_[0-9a-f]{64}$/u.test(value.reportId);
    case "file":
      return exact(value, ["kind", "absolutePath"])
        && typeof value.absolutePath === "string"
        && value.absolutePath.length <= 4_096
        && !value.absolutePath.includes("\0")
        && absolutePath(value.absolutePath);
    default:
      return false;
  }
}

function validItemId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 200
    && !/[\u0000-\u001f\u007f/]/u.test(value);
}

function validReference(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 200
    && !value.includes("\0");
}

function validUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4_096) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function absolutePath(value: string): boolean {
  return value.startsWith("/")
    || /^[A-Za-z]:[\\/]/u.test(value)
    || value.startsWith("\\\\");
}

function exact(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!record(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
