import type { KeyboardEvent } from "react";

export function PermissionModeDialog({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    onCancel();
  };

  return (
    <div className="dialog-backdrop">
      <div
        aria-label="启用完全访问权限"
        aria-modal="true"
        className="permission-mode-dialog"
        onKeyDown={keyDown}
        role="alertdialog"
      >
        <h2>启用完全访问权限</h2>
        <p>启用后，Agent 可以不经逐步确认访问互联网、文件、命令和外部程序。</p>
        <p className="dialog-warning">仅在任务可信、可恢复且处于隔离环境时临时使用。</p>
        <div className="dialog-actions">
          <button autoFocus className="secondary-button" onClick={onCancel} type="button">
            取消
          </button>
          <button className="danger-button" onClick={onConfirm} type="button">
            启用完全访问权限
          </button>
        </div>
      </div>
    </div>
  );
}
