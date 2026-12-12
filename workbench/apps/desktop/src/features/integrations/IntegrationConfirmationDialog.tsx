// Boundary: shared destructive-action confirmation for integration panels.

import { useEffect, useRef } from "react";

import { CatalystAlertDialog } from "../../ui/components/dialog/CatalystAlertDialog";
import type { IntegrationsPageActions } from "./integration-actions";

export interface IntegrationConfirmation {
  action: (actions: IntegrationsPageActions) => Promise<unknown> | unknown;
  confirmLabel: string;
  description: string;
  scope?: "mcp";
  title: string;
}

export function IntegrationConfirmationDialog({
  confirmation,
  disabled,
  onCancel,
  onConfirm,
}: {
  confirmation: IntegrationConfirmation;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (disabled) cancelRef.current?.focus();
  }, [disabled]);

  return (
    <CatalystAlertDialog.Root
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      open
    >
      <CatalystAlertDialog.Portal>
        <CatalystAlertDialog.Viewport className="integration-dialog-backdrop">
          <CatalystAlertDialog.Popup
            className="integration-dialog integration-confirmation"
            initialFocus={confirmRef}
          >
            <CatalystAlertDialog.Title>{confirmation.title}</CatalystAlertDialog.Title>
            <CatalystAlertDialog.Description>
              {confirmation.description}
            </CatalystAlertDialog.Description>
            <div className="integration-dialog-actions">
              <button
                className="primary-button"
                disabled={disabled}
                onClick={onConfirm}
                ref={confirmRef}
                type="button"
              >
                {confirmation.confirmLabel}
              </button>
              <button
                className="secondary-button"
                onClick={onCancel}
                ref={cancelRef}
                type="button"
              >
                取消
              </button>
            </div>
          </CatalystAlertDialog.Popup>
        </CatalystAlertDialog.Viewport>
      </CatalystAlertDialog.Portal>
    </CatalystAlertDialog.Root>
  );
}
