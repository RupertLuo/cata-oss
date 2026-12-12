import {
  forwardRef,
  type ComponentPropsWithoutRef,
} from "react";

import "./CatalystFormControls.css";

export const CatalystTextarea = forwardRef<
  HTMLTextAreaElement,
  ComponentPropsWithoutRef<"textarea">
>(function CatalystTextarea(props, ref) {
  return <textarea {...props} data-catalyst-textarea="" ref={ref} />;
});
