import { ContextMenu } from "@base-ui/react/context-menu";
import type { Menu } from "@base-ui/react/menu";
import { type Ref, useCallback, useRef } from "react";

import { useNativeSurfaceOverlapOcclusion } from "../../overlay/overlay-occlusion-presence";
import "./CatalystMenu.css";

const DEFAULT_COLLISION_AVOIDANCE: Menu.Positioner.Props["collisionAvoidance"] = {
  align: "shift",
  side: "flip",
};

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

function Root(props: ContextMenu.Root.Props) {
  return <ContextMenu.Root {...props} />;
}

function Positioner(props: Menu.Positioner.Props) {
  return (
    <ContextMenu.Positioner
      collisionAvoidance={DEFAULT_COLLISION_AVOIDANCE}
      collisionPadding={8}
      {...props}
      data-catalyst-menu-positioner=""
    />
  );
}

function Popup({ ref: forwardedRef, ...props }: Menu.Popup.Props) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  useNativeSurfaceOverlapOcclusion(popupRef);
  const mergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      popupRef.current = node;
      assignRef(forwardedRef, node);
    },
    [forwardedRef],
  );
  return (
    <ContextMenu.Popup
      {...props}
      aria-labelledby={props["aria-label"] ? "" : props["aria-labelledby"]}
      data-catalyst-menu-popup=""
      ref={mergedRef}
    />
  );
}

export const CatalystContextMenu = {
  ...ContextMenu,
  Popup,
  Positioner,
  Root,
};
