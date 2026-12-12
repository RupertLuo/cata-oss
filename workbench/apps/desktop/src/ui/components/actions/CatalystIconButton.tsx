import { forwardRef } from "react";

import {
  CatalystButton,
  type CatalystButtonProps,
} from "./CatalystButton";

export interface CatalystIconButtonProps
  extends Omit<CatalystButtonProps, "aria-label" | "variant"> {
  "aria-label": string;
}

export const CatalystIconButton = forwardRef<
  HTMLButtonElement,
  CatalystIconButtonProps
>(function CatalystIconButton(props, ref) {
  return (
    <CatalystButton
      {...props}
      data-catalyst-icon-button=""
      ref={ref}
      variant="icon"
    />
  );
});
