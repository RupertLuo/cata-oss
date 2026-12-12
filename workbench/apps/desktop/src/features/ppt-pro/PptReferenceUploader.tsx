// Boundary: reusable PPT Pro file-picker presentation; receives Local Backend-owned opaque resources and
// never reads files or host paths directly.

import { FileSpreadsheet, FileText, Image, Presentation, Upload, X } from "lucide-react";
import { useState, type DragEvent } from "react";
import { hasFileTransfer, transferredFiles } from "../../platform/file-transfer";
import type { PptProFile } from "../../local-backend/ppt-pro/contracts";

export type PptReferenceFile = PptProFile;

export function PptReferenceUploader({
  files,
  helperText = "支持上传各类型格式文件，可从文件夹/微信直接拖入",
  onDropFiles,
  onPick,
  onRemove,
  uploadLabel = "上传参考资料",
}: {
  files: PptReferenceFile[];
  helperText?: string;
  onDropFiles?: (files: File[]) => void | Promise<void>;
  onPick: () => void;
  onRemove: (id: string) => void;
  uploadLabel?: string;
}) {
  const [dropActive, setDropActive] = useState(false);
  const dropEnabled = onDropFiles !== undefined;
  const handleDragOver = (event: DragEvent<HTMLButtonElement>) => {
    if (!dropEnabled || !hasFileTransfer(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropActive(true);
  };
  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    if (!dropEnabled) return;
    event.preventDefault();
    setDropActive(false);
    void onDropFiles(transferredFiles(event.dataTransfer));
  };
  return (
    <div className="ppt-pro-reference-uploader" onPaste={(event) => {
      if (!onDropFiles || event.defaultPrevented) return;
      const pasted = transferredFiles(event.clipboardData);
      if (pasted.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      void onDropFiles(pasted);
    }}>
      <button
        aria-label={uploadLabel}
        className="ppt-pro-reference-drop"
        data-drop-active={dropActive || undefined}
        onDragEnd={() => setDropActive(false)}
        onDragLeave={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next)) return;
          setDropActive(false);
        }}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onClick={onPick}
        type="button"
      >
        <Upload aria-hidden="true" size={19} />
        <span>{dropActive ? "松开即可添加" : uploadLabel}</span>
        <small>{helperText}</small>
      </button>
      {files.length > 0 ? (
        <ul className="ppt-pro-reference-list">
          {files.map((file) => (
            <li key={file.id}>
              <ReferenceIcon name={file.name} />
              <span title={file.name}>{file.name}</span>
              <button
                aria-label={`移除 ${file.name}`}
                onClick={() => onRemove(file.id)}
                type="button"
              >
                <X aria-hidden="true" size={15} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ReferenceIcon({ name }: { name: string }) {
  const extension = name.split(".").at(-1)?.toLowerCase();
  if (extension === "ppt" || extension === "pptx") return <Presentation aria-hidden="true" size={17} />;
  if (extension === "xls" || extension === "xlsx") return <FileSpreadsheet aria-hidden="true" size={17} />;
  if (["jpeg", "jpg", "png", "webp"].includes(extension ?? "")) {
    return <Image aria-hidden="true" size={17} />;
  }
  return <FileText aria-hidden="true" size={17} />;
}
