import { NumberField } from "@base-ui/react/number-field";
import { forwardRef } from "react";

import "./CatalystFormControls.css";

const CatalystNumberFieldRoot = forwardRef<
  HTMLDivElement,
  NumberField.Root.Props
>(function CatalystNumberFieldRoot(props, ref) {
  return <NumberField.Root {...props} data-catalyst-number-field="" ref={ref} />;
});

const CatalystNumberFieldInput = forwardRef<
  HTMLInputElement,
  NumberField.Input.Props
>(function CatalystNumberFieldInput(props, ref) {
  return <NumberField.Input {...props} data-catalyst-number-input="" ref={ref} />;
});

export const CatalystNumberField = {
  Root: CatalystNumberFieldRoot,
  Input: CatalystNumberFieldInput,
};
