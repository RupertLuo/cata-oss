import { Tooltip } from "@base-ui/react/tooltip";

import "./CatalystTooltip.css";

function Positioner(props: Tooltip.Positioner.Props) {
  return <Tooltip.Positioner {...props} data-catalyst-tooltip-positioner="" />;
}

function Popup(props: Tooltip.Popup.Props) {
  return <Tooltip.Popup {...props} data-catalyst-tooltip-popup="" role="tooltip" />;
}

export const CatalystTooltip = {
  ...Tooltip,
  Popup,
  Positioner,
};
