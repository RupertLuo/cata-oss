import { Dialog } from "@base-ui/react/dialog";
import { forwardRef } from "react";

import { useModalOverlayRegistration } from "../../overlay/modal-overlay-presence";

export interface CatalystDialogRootProps extends Omit<
  Dialog.Root.Props,
  "disablePointerDismissal" | "modal" | "onOpenChange" | "open"
> {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}

function CatalystDialogRoot({
  onOpenChange,
  open,
  ...props
}: CatalystDialogRootProps) {
  useModalOverlayRegistration(open);

  return (
    <Dialog.Root
      {...props}
      disablePointerDismissal
      modal
      onOpenChange={(open) => onOpenChange?.(open)}
      open={open}
    />
  );
}

const CatalystDialogViewport = forwardRef<
  HTMLDivElement,
  Dialog.Viewport.Props
>(function CatalystDialogViewport(props, ref) {
  return (
    <Dialog.Viewport
      {...props}
      data-catalyst-dialog-viewport=""
      ref={ref}
    />
  );
});

const CatalystDialogPopup = forwardRef<
  HTMLDivElement,
  Dialog.Popup.Props
>(function CatalystDialogPopup(props, ref) {
  return (
    <Dialog.Popup
      {...props}
      data-catalyst-dialog-popup=""
      ref={ref}
    />
  );
});

export const CatalystDialog = {
  Root: CatalystDialogRoot,
  Portal: Dialog.Portal,
  Viewport: CatalystDialogViewport,
  Popup: CatalystDialogPopup,
  Title: Dialog.Title,
  Description: Dialog.Description,
  Close: Dialog.Close,
};
