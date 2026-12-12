import { Checkbox } from "@base-ui/react/checkbox";
import { forwardRef } from "react";

import "./CatalystFormControls.css";

const CatalystCheckboxRoot = forwardRef<HTMLElement, Checkbox.Root.Props>(
  function CatalystCheckboxRoot(props, ref) {
    return <Checkbox.Root {...props} data-catalyst-checkbox="" ref={ref} />;
  },
);

const CatalystCheckboxIndicator = forwardRef<
  HTMLSpanElement,
  Checkbox.Indicator.Props
>(function CatalystCheckboxIndicator(props, ref) {
  return (
    <Checkbox.Indicator
      {...props}
      data-catalyst-checkbox-indicator=""
      ref={ref}
    />
  );
});

export const CatalystCheckbox = {
  Root: CatalystCheckboxRoot,
  Indicator: CatalystCheckboxIndicator,
};
