import { Drawer } from "@base-ui/react/drawer";
import { forwardRef } from "react";

import { useModalOverlayRegistration } from "../../overlay/modal-overlay-presence";
import "./CatalystDrawer.css";

export interface CatalystDrawerRootProps extends Omit<
  Drawer.Root.Props,
  "disablePointerDismissal" | "modal" | "onOpenChange" | "open"
> {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}

function CatalystDrawerRoot({
  onOpenChange,
  open,
  ...props
}: CatalystDrawerRootProps) {
  useModalOverlayRegistration(open);

  return (
    <Drawer.Root
      {...props}
      disablePointerDismissal
      modal
      onOpenChange={(nextOpen) => onOpenChange?.(nextOpen)}
      open={open}
      swipeDirection={props.swipeDirection ?? "right"}
    />
  );
}

const CatalystDrawerBackdrop = forwardRef<
  HTMLDivElement,
  Drawer.Backdrop.Props
>(function CatalystDrawerBackdrop(props, ref) {
  return <Drawer.Backdrop {...props} data-catalyst-drawer-backdrop="" ref={ref} />;
});

const CatalystDrawerPopup = forwardRef<
  HTMLDivElement,
  Drawer.Popup.Props
>(function CatalystDrawerPopup(props, ref) {
  return <Drawer.Popup {...props} data-catalyst-drawer-popup="" ref={ref} />;
});

export const CatalystDrawer = {
  Root: CatalystDrawerRoot,
  Portal: Drawer.Portal,
  Viewport: Drawer.Viewport,
  Backdrop: CatalystDrawerBackdrop,
  Popup: CatalystDrawerPopup,
  Content: Drawer.Content,
  Title: Drawer.Title,
  Description: Drawer.Description,
  Close: Drawer.Close,
};
