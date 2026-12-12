import { Field } from "@base-ui/react/field";
import { forwardRef } from "react";

import "./CatalystFormControls.css";

const CatalystFieldRoot = forwardRef<HTMLDivElement, Field.Root.Props>(
  function CatalystFieldRoot(props, ref) {
    return <Field.Root {...props} data-catalyst-field="" ref={ref} />;
  },
);

const CatalystFieldLabel = forwardRef<HTMLElement, Field.Label.Props>(
  function CatalystFieldLabel(props, ref) {
    return <Field.Label {...props} data-catalyst-field-label="" ref={ref} />;
  },
);

const CatalystFieldDescription = forwardRef<
  HTMLParagraphElement,
  Field.Description.Props
>(function CatalystFieldDescription(props, ref) {
  return <Field.Description {...props} data-catalyst-field-description="" ref={ref} />;
});

const CatalystFieldError = forwardRef<HTMLDivElement, Field.Error.Props>(
  function CatalystFieldError(props, ref) {
    return <Field.Error {...props} data-catalyst-field-error="" ref={ref} />;
  },
);

export const CatalystField = {
  Root: CatalystFieldRoot,
  Label: CatalystFieldLabel,
  Description: CatalystFieldDescription,
  Error: CatalystFieldError,
};
