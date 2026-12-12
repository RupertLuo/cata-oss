import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { forwardRef } from "react";

import "./CatalystFormControls.css";

function CatalystRadioGroupRoot<Value>(props: RadioGroup.Props<Value>) {
  return <RadioGroup {...props} data-catalyst-radio-group="" />;
}

function CatalystRadio<Value>(props: Radio.Root.Props<Value>) {
  return <Radio.Root {...props} data-catalyst-radio="" />;
}

const CatalystRadioIndicator = forwardRef<
  HTMLSpanElement,
  Radio.Indicator.Props
>(function CatalystRadioIndicator(props, ref) {
  return (
    <Radio.Indicator
      {...props}
      data-catalyst-radio-indicator=""
      ref={ref}
    />
  );
});

export const CatalystRadioGroup = {
  Root: CatalystRadioGroupRoot,
  Radio: CatalystRadio,
  Indicator: CatalystRadioIndicator,
};
