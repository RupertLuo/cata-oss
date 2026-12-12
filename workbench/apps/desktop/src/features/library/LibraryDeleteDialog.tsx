import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import type { AppFailure } from "../../local-backend/app-failure";
import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

export function LibraryDeleteDialog({
  open,
  busy,
  deleteCount,
  keepCount,
  failure,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  deleteCount: number;
  keepCount: number;
  failure: AppFailure | null;
  onCancel(): void;
  onConfirm(): void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    returnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const background =
      document.querySelector<HTMLElement>('[role="application"]') ??
      document.getElementById("root");
    const wasInert = background?.inert ?? false;
    if (background) background.inert = true;
    return () => {
      if (background) background.inert = wasInert;
    };
  }, [open]);
  const trapFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const controls = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [href], [tabindex="0"]',
      ),
    );
    if (!controls.length) {
      event.preventDefault();
      return;
    }
    const index = controls.indexOf(document.activeElement as HTMLElement);
    event.preventDefault();
    controls[
      (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
    ].focus();
  };
  return (
    <CatalystAlertDialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value && !busy) onCancel();
      }}
    >
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="library-dialog-backdrop">
          <CatalystAlertDialog.Popup
            className="library-dialog"
            initialFocus={cancelRef}
            finalFocus={returnFocus}
            onKeyDown={trapFocus}
          >
            <CatalystAlertDialog.Title>
              移除最后归属？
            </CatalystAlertDialog.Title>
            <CatalystAlertDialog.Description>
              {keepCount} 份资料将由另一归属保留，{deleteCount}{" "}
              份资料将从资料库彻底删除。原始来源文件不会删除。
            </CatalystAlertDialog.Description>
            {failure ? (
              <ErrorNotice compact context="移除资料失败" failure={failure} />
            ) : null}
            <div>
              <button ref={cancelRef} disabled={busy} onClick={onCancel}>
                取消
              </button>
              <button
                className="library-danger"
                disabled={busy}
                onClick={onConfirm}
              >
                {busy ? "正在处理…" : "确认删除"}
              </button>
            </div>
          </CatalystAlertDialog.Popup>
        </CatalystAlertDialog.Viewport>
      </CatalystAlertDialog.Portal>
    </CatalystAlertDialog.Root>
  );
}
