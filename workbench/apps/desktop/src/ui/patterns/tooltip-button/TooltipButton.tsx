import {
  forwardRef,
  type ReactNode,
} from "react";

import {
  CatalystIconButton,
  type CatalystIconButtonProps,
} from "../../components/actions/CatalystIconButton";
import { CatalystTooltip } from "../../components/tooltip/CatalystTooltip";

export type TooltipButtonPlacement = "top" | "bottom" | "left" | "right";

export interface TooltipButtonProps extends CatalystIconButtonProps {
  label: ReactNode;
  placement?: TooltipButtonPlacement;
}

export const TooltipButton = forwardRef<HTMLButtonElement, TooltipButtonProps>(
  function TooltipButton(
    {
      disabled,
      label,
      placement = "top",
      ...buttonProps
    },
    ref,
  ) {
    return (
      <CatalystTooltip.Root disabled={disabled}>
        <CatalystTooltip.Trigger
          delay={0}
          render={(
            <CatalystIconButton
              {...buttonProps}
              disabled={disabled}
              ref={ref}
            />
          )}
        />
        <CatalystTooltip.Portal>
          <CatalystTooltip.Positioner
            align="center"
            data-testid="tooltip-button-positioner"
            side={placement}
            sideOffset={8}
          >
            <CatalystTooltip.Popup data-tooltip-button-popup="">
              {label}
            </CatalystTooltip.Popup>
          </CatalystTooltip.Positioner>
        </CatalystTooltip.Portal>
      </CatalystTooltip.Root>
    );
  },
);
