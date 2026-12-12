// Boundary: Workbench Renderer confirmation UI; delegates all Thread mutations to callers.

import { useRef, useState } from "react";

import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { CatalystCheckbox } from "../../ui/components/form/CatalystCheckbox";

export type ConfirmableThreadAction = "archive" | "pin" | "rollback" | "unpin";

export function ThreadActionDialog({
  action,
  label,
  onCancel,
  onConfirm,
}: {
  action: ConfirmableThreadAction;
  label: string;
  onCancel: () => void;
  onConfirm: (skipFutureConfirmations: boolean) => void;
}) {
  const [skipFutureConfirmations, setSkipFutureConfirmations] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const { confirmLabel, description, title, warning } = actionCopy(action, label);
  return (
    <CatalystAlertDialog.Root
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      open
    >
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="dialog-backdrop">
          <CatalystAlertDialog.Popup
            className="thread-action-dialog"
            initialFocus={confirmRef}
          >
            <CatalystAlertDialog.Title>{title}</CatalystAlertDialog.Title>
            <CatalystAlertDialog.Description>
              {description}
            </CatalystAlertDialog.Description>
            {warning ? <p className="dialog-warning">{warning}</p> : null}
            <label className="thread-action-remember">
              <CatalystCheckbox.Root
                checked={skipFutureConfirmations}
                onCheckedChange={setSkipFutureConfirmations}
              >
                <CatalystCheckbox.Indicator />
              </CatalystCheckbox.Root>
              <span>以后不再询问（可在设置中重新开启）</span>
            </label>
            <div className="dialog-actions">
              <button
                className="primary-button"
                onClick={() => onConfirm(skipFutureConfirmations)}
                ref={confirmRef}
                type="button"
              >
                {confirmLabel}
              </button>
              <button className="secondary-button" onClick={onCancel} type="button">取消</button>
            </div>
          </CatalystAlertDialog.Popup>
        </CatalystAlertDialog.Viewport>
      </CatalystAlertDialog.Portal>
    </CatalystAlertDialog.Root>
  );
}

function actionCopy(action: ConfirmableThreadAction, label: string) {
  switch (action) {
    case "archive":
      return {
        confirmLabel: "确认归档",
        description: "归档后，对话会从当前列表移到“已归档”，之后仍可恢复。",
        title: `归档 ${label}`,
        warning: null,
      };
    case "pin":
      return {
        confirmLabel: "确认置顶",
        description: "置顶后，对话会显示在同类列表顶部。",
        title: `置顶 ${label}`,
        warning: null,
      };
    case "unpin":
      return {
        confirmLabel: "取消置顶",
        description: "取消置顶后，对话会恢复到普通排序。",
        title: `取消置顶 ${label}`,
        warning: null,
      };
    case "rollback":
      return {
        confirmLabel: "回滚上一轮",
        description: "这会移除最后一轮对话历史，但不会撤销本地文件修改。",
        title: `回滚 ${label}`,
        warning: "原生回滚接口已弃用，后续版本会替换此能力。",
      };
  }
}
