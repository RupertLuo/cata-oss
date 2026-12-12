import { AlertDialog } from "@base-ui/react/alert-dialog";
import { forwardRef } from "react";

import { useModalOverlayRegistration } from "../../overlay/modal-overlay-presence";

export interface CatalystAlertDialogRootProps extends Omit<
  AlertDialog.Root.Props,
  "onOpenChange" | "open"
> {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}

function CatalystAlertDialogRoot({
  onOpenChange,
  open,
  ...props
}: CatalystAlertDialogRootProps) {
  useModalOverlayRegistration(open);

  return (
    <AlertDialog.Root
      {...props}
      onOpenChange={(open) => onOpenChange?.(open)}
      open={open}
    />
  );
}

const CatalystAlertDialogViewport = forwardRef<
  HTMLDivElement,
  AlertDialog.Viewport.Props
>(function CatalystAlertDialogViewport(props, ref) {
  return (
    <AlertDialog.Viewport
      {...props}
      data-catalyst-dialog-viewport=""
      ref={ref}
    />
  );
});

const CatalystAlertDialogPopup = forwardRef<
  HTMLDivElement,
  AlertDialog.Popup.Props
>(function CatalystAlertDialogPopup(props, ref) {
  return (
    <AlertDialog.Popup
      {...props}
      data-catalyst-dialog-popup=""
      ref={ref}
    />
  );
});

export const CatalystAlertDialog = {
  Root: CatalystAlertDialogRoot,
  Portal: AlertDialog.Portal,
  Viewport: CatalystAlertDialogViewport,
  Popup: CatalystAlertDialogPopup,
  Title: AlertDialog.Title,
  Description: AlertDialog.Description,
  Close: AlertDialog.Close,
};
