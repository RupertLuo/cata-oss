import { ArrowLeft, Download, WandSparkles } from "lucide-react";
import type { Ref } from "react";

import type { MeetingFileResource } from "../../../local-backend/meeting";
import { openArtifactPath } from "../../../platform/artifact-open";
import { DocumentPreview } from "../../preview/DocumentPreview";

export function MeetingPreview({
  file,
  editButtonRef,
  onBack,
  onEdit,
  onExport,
}: {
  file: MeetingFileResource;
  editButtonRef?: Ref<HTMLButtonElement>;
  onBack(): void;
  onEdit(): void;
  onExport(): void;
}) {
  if (!file.previewPath) return null;
  const target = {
    mimeType: file.mimeType,
    name: file.name,
    path: file.previewPath,
  };
  return (
    <section aria-label="会议文件预览" className="meeting-preview">
      <header>
        <button className="secondary-button compact" onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" size={15} />
          <span>返回文件列表</span>
        </button>
        <div className="meeting-preview-actions">
          {file.kind === "minutes" ? (
            <button
              className="secondary-button compact"
              onClick={onEdit}
              ref={editButtonRef}
              type="button"
            >
              <WandSparkles aria-hidden="true" size={15} />
              AI 修改
            </button>
          ) : null}
          <button className="secondary-button compact" onClick={onExport} type="button">
            <Download aria-hidden="true" size={15} />
            <span>下载文件</span>
          </button>
        </div>
      </header>
      <div className="meeting-preview-document">
        <DocumentPreview
          onOpenWithDefault={(previewTarget) => openArtifactPath(previewTarget.path)}
          target={target}
        />
      </div>
    </section>
  );
}
