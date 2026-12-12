// Boundary: PPT Pro reference selection only; callers retain draft updates, handle ownership,
// diagnostics, and submission lifecycle. No host capability or backend authority lives here.

import type { PptProFile } from "../../local-backend/ppt-pro/contracts";
import {
  isSupportedPptProReferenceName,
  unsupportedPptProReferenceMessage,
} from "./reference-file-policy";
import { mergePptProFileSelection } from "./usePptProFileOwnership";

type ReleaseReferences = (fileIds: string[]) => void;

export function selectSupportedPptProReferences(
  selected: PptProFile[],
  release: ReleaseReferences,
) {
  const supported = selected.filter((file) =>
    isSupportedPptProReferenceName(file.name),
  );
  const unsupported = selected.filter(
    (file) => !isSupportedPptProReferenceName(file.name),
  );
  release(unsupported.map((file) => file.id));
  return {
    files: supported,
    message: unsupportedPptProReferenceMessage(unsupported),
  };
}

export function appendPptProReferences(
  current: PptProFile[],
  incoming: PptProFile[],
  release: ReleaseReferences,
): PptProFile[] {
  const merged = mergePptProFileSelection(current, incoming, 32);
  release(merged.rejected.map((file) => file.id));
  return merged.accepted;
}

interface ReferenceDropResult {
  // null means no draft update; [] remains a valid revision update.
  files: PptProFile[] | null;
  message: string | null;
}

export async function importPptProReferenceDrop(
  files: File[],
  importReferences: (files: File[]) => Promise<PptProFile[]>,
  mode: "create" | "reviseExisting",
): Promise<ReferenceDropResult> {
  if (mode === "create" && files.length === 0) {
    return {
      files: null,
      message:
        "请从系统文件管理器或微信拖入文件或图片，聊天文字和链接无法作为参考资料。",
    };
  }
  const unsupportedMessage = unsupportedPptProReferenceMessage(files);
  if (unsupportedMessage) return { files: null, message: unsupportedMessage };
  const selected = await importReferences(files);
  if (mode === "create" && selected.length === 0) {
    return {
      files: null,
      message: "未能读取文件，请确认文件已下载到本机且未损坏。",
    };
  }
  return {
    files: selected,
    message:
      mode === "create" && selected.length < files.length
        ? `已添加 ${selected.length} 个文件，另有 ${files.length - selected.length} 个文件格式不受支持或无法读取。`
        : null,
  };
}
