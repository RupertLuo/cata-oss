import { Switch } from "@base-ui/react/switch";
import { forwardRef } from "react";

import "./CatalystFormControls.css";

const CatalystSwitchRoot = forwardRef<HTMLElement, Switch.Root.Props>(
  function CatalystSwitchRoot(props, ref) {
    return <Switch.Root {...props} data-catalyst-switch="" ref={ref} />;
  },
);

const CatalystSwitchThumb = forwardRef<HTMLSpanElement, Switch.Thumb.Props>(
  function CatalystSwitchThumb(props, ref) {
    return <Switch.Thumb {...props} data-catalyst-switch-thumb="" ref={ref} />;
  },
);

export const CatalystSwitch = {
  Root: CatalystSwitchRoot,
  Thumb: CatalystSwitchThumb,
};
