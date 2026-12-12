import { PackageOpen } from "lucide-react";
import { forwardRef } from "react";
import type {
  ComponentPropsWithoutRef,
  MouseEventHandler,
} from "react";

import { GlassIcons } from "../../ui/components/glass-icons";

type TransferStationTriggerProps = Omit<
  ComponentPropsWithoutRef<"button">,
  "children" | "className" | "type"
> & {
  acceptingCount: number;
  count: number;
  dropTargetProps: Pick<
    ComponentPropsWithoutRef<"div">,
    "onDragEnter" | "onDragLeave" | "onDragOver" | "onDrop"
  >;
  dropActive: boolean;
  onMovementClickCapture?: MouseEventHandler<HTMLDivElement>;
  preparing: boolean;
};

export const TransferStationTrigger = forwardRef<
  HTMLButtonElement,
  TransferStationTriggerProps
>(function TransferStationTrigger({
  acceptingCount,
  count,
  dropTargetProps,
  dropActive,
  onMovementClickCapture,
  preparing,
  ...props
}, ref) {
  const label = dropActive
    ? "放入中转站"
    : acceptingCount > 0 ? `正在接收 ${acceptingCount} 个条目`
    : count > 0 ? `中转站，${count} 个条目` : "放入中转站";
  return (
    <div
      {...dropTargetProps}
      className="transfer-station-trigger-wrap"
      onClickCapture={onMovementClickCapture}
    >
      <GlassIcons
        className="transfer-station-glass-icons"
        items={[{
          active: dropActive,
          buttonProps: { ...props, ref },
          color: "contrast",
          customClass: "transfer-station-trigger",
          icon: <PackageOpen size={15} strokeWidth={1.8} />,
          label,
        }]}
        showLabels={false}
        size={44}
      />
      {count > 0 ? (
        <span className="transfer-station-count">{count > 99 ? "99+" : count}</span>
      ) : null}
      {preparing ? <span aria-hidden="true" className="transfer-station-preparing" /> : null}
    </div>
  );
});
