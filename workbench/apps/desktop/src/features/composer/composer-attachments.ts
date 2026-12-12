// Boundary: pure Composer attachment tree, serialization, and presentation helpers.

import type { TurnAttachment } from "../../local-backend/contracts";

export function mergeAttachmentsWithinLimit(
  left: TurnAttachment[],
  right: TurnAttachment[],
  maximumAttachmentLeaves: number,
): { attachments: TurnAttachment[]; rejected: boolean } {
  const merged = left.map(copyAttachment);
  for (const attachment of right) {
    const index = merged.findIndex((item) => item.path === attachment.path);
    if (index >= 0) merged[index] = { ...merged[index], ...copyAttachment(attachment) };
    else merged.push(copyAttachment(attachment));
  }
  return attachmentLeafCount(merged) <= maximumAttachmentLeaves
    ? { attachments: merged, rejected: false }
    : { attachments: left.map(copyAttachment), rejected: true };
}

export function attachmentLeafCount(attachments: TurnAttachment[]): number {
  return attachments.reduce((total, attachment) => (
    total + (attachment.entryKind === "directory"
      ? attachmentLeafCount(attachment.files ?? [])
      : 1)
  ), 0);
}

export function attachmentLimitNotice(maximumAttachmentLeaves: number): string {
  return maximumAttachmentLeaves === 22
    ? "精选首页每轮最多添加 22 个附件文件；系统还会加入 10 个精选数据文件。"
    : `每轮最多添加 ${maximumAttachmentLeaves} 个附件文件。`;
}

export function serializeTurnAttachment(attachment: TurnAttachment): TurnAttachment {
  const serialized: TurnAttachment = {
    name: attachment.name,
    path: attachment.path,
    kind: attachment.kind,
  };
  return attachment.entryKind === "directory"
    ? { ...serialized, entryKind: "directory", files: (attachment.files ?? []).map(serializeTurnAttachment) }
    : serialized;
}

export function copyAttachment(attachment: TurnAttachment): TurnAttachment {
  return {
    ...attachment,
    ...(attachment.files ? { files: attachment.files.map(copyAttachment) } : {}),
  };
}

export function middleTruncateName(name: string, kind: "file" | "directory", maximum = 32): string {
  if (name.length <= maximum) return name;
  const extensionIndex = kind === "file" ? name.lastIndexOf(".") : -1;
  const extension = extensionIndex > 0 ? name.slice(extensionIndex) : "";
  const suffixLength = Math.max(extension.length, Math.min(12, Math.floor(maximum * 0.4)));
  const prefixLength = Math.max(6, maximum - suffixLength - 1);
  return `${name.slice(0, prefixLength)}…${name.slice(-suffixLength)}`;
}
