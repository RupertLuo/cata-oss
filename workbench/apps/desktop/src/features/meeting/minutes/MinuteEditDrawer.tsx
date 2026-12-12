import { X } from "lucide-react";
import { type KeyboardEvent } from "react";

import type { ReasoningEffort } from "../../../local-backend/contracts";
import type { MeetingEditRequest, MinuteVersionResource } from "../../../local-backend/meeting";
import type { ReadyModelSelection } from "../../../state/workbench-store";
import { Composer } from "../../composer/Composer";

export function MinuteEditDrawer({
  file,
  modelId,
  models,
  onCancel,
  onModelChange,
  onOpenProviderSettings,
  onSubmit,
}: {
  file: MinuteVersionResource;
  modelId: string | null;
  models: ReadyModelSelection[];
  onCancel(): void;
  onModelChange(
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | unknown;
  onOpenProviderSettings(): void;
  onSubmit(request: MeetingEditRequest): Promise<void> | void;
}) {
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <aside
      aria-label="AI 修改会议纪要"
      className="meeting-minute-edit-drawer"
      onKeyDown={keyDown}
    >
      <header>
        <div>
          <small>基于当前版本继续修改</small>
          <h2>AI 修改会议纪要</h2>
        </div>
        <button aria-label="关闭 AI 修改" className="icon-button" onClick={onCancel} type="button">
          <X aria-hidden="true" size={17} />
        </button>
      </header>
      <div className="meeting-minute-edit-drawer-body">
        <strong className="meeting-minute-edit-file">{file.name}</strong>
        <p>将保留当前版本，并生成一个新版本。</p>
        <Composer
          attachmentInputEnabled={false}
          capabilities={[]}
          disabled={!modelId}
          focusRevision={0}
          inputLabel="修改要求"
          models={models}
          onModelChange={async (nextModelId, reasoningEffort) => {
            await onModelChange(nextModelId, reasoningEffort);
          }}
          onOpenProviderSettings={onOpenProviderSettings}
          onPrewarm={async () => undefined}
          onSend={async (
            prompt,
            _skills,
            _attachments,
            reasoningEffort,
          ) => {
            if (!modelId) return;
            await onSubmit({ modelId, prompt, reasoningEffort });
          }}
          selectedModelId={modelId}
          showAddButton={false}
          showContext={false}
          showPermissionMode={false}
          showPlacement={false}
          showSkillPicker={false}
          showSkillReadyStatus={false}
        />
      </div>
    </aside>
  );
}
