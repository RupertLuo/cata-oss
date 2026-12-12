import { useRef, useState } from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { CatalystField } from "../../ui/components/form/CatalystField";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { recordFailure } from "../../platform/error-diagnostics";

export function RenameDialog({
  failureContext,
  fieldLabel,
  initialValue,
  onClose,
  onConfirm,
  toFailure,
  title,
}: {
  failureContext: string;
  fieldLabel: string;
  initialValue: string;
  onClose: () => void;
  onConfirm: (value: string) => Promise<unknown> | unknown;
  toFailure: (error: unknown) => AppFailure;
  title: string;
}) {
  const [name, setName] = useState(initialValue);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const value = name.trim();
  const unchanged = value === initialValue.trim();

  const confirm = async () => {
    if (inFlight.current || !value || unchanged) return;
    inFlight.current = true;
    setPending(true);
    setFailure(null);
    let succeeded = false;
    try {
      await onConfirm(value);
      succeeded = true;
    } catch (error) {
      recordFailure("workspace.rename", error);
      setFailure(toFailure(error));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
    if (succeeded) onClose();
  };

  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="dialog-backdrop">
          <CatalystDialog.Popup className="thread-action-dialog" initialFocus={inputRef}>
            <CatalystDialog.Title>{title}</CatalystDialog.Title>
            <CatalystField.Root render={<label />}>
              {fieldLabel}
              <CatalystInput
                disabled={pending}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void confirm();
                  }
                }}
                onValueChange={setName}
                ref={inputRef}
                value={name}
              />
            </CatalystField.Root>
            {failure ? <ErrorNotice compact context={failureContext} failure={failure} /> : null}
            <div className="dialog-actions">
              <button
                className="primary-button"
                disabled={pending || !value || unchanged}
                onClick={() => void confirm()}
                type="button"
              >
                保存名称
              </button>
              <button className="secondary-button" disabled={pending} onClick={onClose} type="button">
                取消
              </button>
            </div>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}
