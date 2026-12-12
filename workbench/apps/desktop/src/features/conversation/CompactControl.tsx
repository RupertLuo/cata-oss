import { Archive } from "lucide-react";

import { TooltipButton } from "../../ui/patterns/tooltip-button/TooltipButton";

export function CompactControl({
  compacting,
  loaded,
  onCompact,
  running,
}: {
  compacting: boolean;
  loaded: boolean;
  onCompact: () => void;
  running: boolean;
}) {
  const label = compacting ? "正在压缩上下文" : "压缩上下文";
  return (
    <span
      {...(compacting ? { "aria-label": label, role: "status" } : {})}
      className="compact-control"
    >
      <TooltipButton
        aria-label={label}
        className="utility-button compact-context-button"
        disabled={!loaded || running || compacting}
        label={label}
        onClick={onCompact}
        placement="bottom"
        type="button"
      >
        <Archive aria-hidden="true" size={15} />
      </TooltipButton>
    </span>
  );
}
