import { useRef, useState } from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import type { ProjectResource } from "../../local-backend/contracts";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { RenameDialog } from "./RenameDialog";

export function ProjectActionDialog({
  action,
  onCancel,
  onConfirm,
  project,
}: {
  action: "archive" | "remove" | "rename";
  onCancel: () => void;
  onConfirm: (value?: string) => Promise<unknown> | unknown;
  project: ProjectResource;
}) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const title = action === "rename"
    ? `重命名 ${project.name}`
    : action === "archive"
      ? `归档 ${project.name} 的对话`
      : `移除项目 ${project.name}`;
  const confirm = async () => {
    if (pending) return;
    setPending(true);
    setFailure(null);
    try {
      await onConfirm();
    } catch (error) {
      recordFailure(projectActionOperation(action), error);
      setFailure(toAppFailure(error, projectActionFallback(action)));
    } finally {
      setPending(false);
    }
  };
  if (action === "rename") {
    return (
      <RenameDialog
        failureContext="项目重命名失败"
        fieldLabel="项目名称"
        initialValue={project.name}
        onClose={onCancel}
        onConfirm={onConfirm}
        title={title}
        toFailure={(error) => {
          recordFailure(projectActionOperation(action), error);
          return toAppFailure(error, projectActionFallback(action));
        }}
      />
    );
  }

  const description = action === "archive"
    ? "该项目下的全部对话会移到“已归档”，项目和本地文件仍会保留。"
    : "项目只会从 Workbench 侧栏移除，不会删除 Finder 中的任何文件。";
  const actions = (
    <div className="dialog-actions">
      <button
        className="primary-button"
        disabled={pending}
        onClick={() => void confirm()}
        ref={confirmRef}
        type="button"
      >
        {action === "archive" ? "确认归档" : "确认移除"}
      </button>
      <button className="secondary-button" disabled={pending} onClick={onCancel} type="button">取消</button>
    </div>
  );
  return (
    <CatalystAlertDialog.Root
      onOpenChange={(open) => {
        if (!open && !pending) onCancel();
      }}
      open
    >
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="dialog-backdrop">
          <CatalystAlertDialog.Popup className="thread-action-dialog" initialFocus={confirmRef}>
            <CatalystAlertDialog.Title>{title}</CatalystAlertDialog.Title>
            <CatalystAlertDialog.Description>{description}</CatalystAlertDialog.Description>
            {failure ? <ErrorNotice compact context={projectActionContext(action)} failure={failure} /> : null}
            {actions}
          </CatalystAlertDialog.Popup>
        </CatalystAlertDialog.Viewport>
      </CatalystAlertDialog.Portal>
    </CatalystAlertDialog.Root>
  );
}

function projectActionOperation(action: "archive" | "remove" | "rename"): string {
  return action === "rename"
    ? "project.rename"
    : action === "archive"
      ? "project.archive"
      : "project.remove";
}

function projectActionFallback(action: "archive" | "remove" | "rename"): AppFailure {
  if (action === "rename") {
    return {
      status: null,
      code: "project_rename_failed",
      message: "The project name could not be saved.",
      action: "Refresh the project and retry.",
      retryable: true,
      diagnostic: null,
    };
  }
  return {
    status: null,
    code: action === "archive" ? "project_archive_failed" : "project_remove_failed",
    message: action === "archive"
      ? "The project's conversations could not be archived."
      : "The project could not be removed.",
    action: "Refresh the project and retry.",
    retryable: true,
    diagnostic: null,
  };
}

function projectActionContext(action: "archive" | "remove"): string {
  return action === "archive" ? "项目归档失败" : "项目移除失败";
}
