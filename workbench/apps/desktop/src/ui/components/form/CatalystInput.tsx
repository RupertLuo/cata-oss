import { Input } from "@base-ui/react/input";
import {
  forwardRef,
  type Ref,
} from "react";

import "./CatalystFormControls.css";

export const CatalystInput = forwardRef<HTMLInputElement, Input.Props>(
  function CatalystInput(props, ref) {
    return (
      <Input
        {...props}
        data-catalyst-input=""
        ref={ref as Ref<HTMLElement>}
      />
    );
  },
);
