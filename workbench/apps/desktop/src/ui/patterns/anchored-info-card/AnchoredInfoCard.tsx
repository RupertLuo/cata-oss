import { type ReactNode, useMemo } from "react";

import { CatalystTooltip } from "../../components/tooltip/CatalystTooltip";
import "./AnchoredInfoCard.css";

export interface AnchoredInfoCardProps {
  anchorRect: DOMRect | null;
  children: ReactNode;
  className?: string;
  open: boolean;
}

export function AnchoredInfoCard({
  anchorRect,
  children,
  className,
  open,
}: AnchoredInfoCardProps): ReactNode {
  const anchor = useMemo(
    () => anchorRect
      ? { getBoundingClientRect: () => anchorRect }
      : null,
    [anchorRect],
  );

  if (!open || !anchor) return null;

  return (
    <CatalystTooltip.Root open>
      <CatalystTooltip.Portal>
        <CatalystTooltip.Positioner
          align="start"
          anchor={anchor}
          collisionAvoidance={{
            align: "shift",
            fallbackAxisSide: "end",
            side: "flip",
          }}
          positionMethod="fixed"
          side="right"
          sideOffset={8}
        >
          <CatalystTooltip.Popup
            className={[
              "catalyst-anchored-info-card",
              className,
            ].filter(Boolean).join(" ")}
          >
            {children}
          </CatalystTooltip.Popup>
        </CatalystTooltip.Positioner>
      </CatalystTooltip.Portal>
    </CatalystTooltip.Root>
  );
}
