import { Popover } from "@base-ui/react/popover";

import "./CatalystPopover.css";

function Root<Payload>(props: Popover.Root.Props<Payload>) {
  return <Popover.Root {...props} modal={false} />;
}

function Positioner(props: Popover.Positioner.Props) {
  return <Popover.Positioner {...props} data-catalyst-popover-positioner="" />;
}

function Popup(props: Popover.Popup.Props) {
  return <Popover.Popup {...props} data-catalyst-popover-popup="" role={props.role ?? "region"} />;
}

export const CatalystPopover = {
  ...Popover,
  Popup,
  Positioner,
  Root,
};
