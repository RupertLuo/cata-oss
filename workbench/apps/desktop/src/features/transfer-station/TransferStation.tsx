import { motion } from "motion/react";

import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { useOverlayOcclusionRegistration } from "../../ui/overlay/overlay-occlusion-presence";
import { TransferStationPopover } from "./TransferStationPopover";
import { TransferStationTrigger } from "./TransferStationTrigger";
import type { TransferStationProps } from "./types";
import { useTransferStationController } from "./useTransferStationController";
import { useTransferStationPosition } from "./useTransferStationPosition";
import "./transfer-station.css";

export function TransferStation({
  binding,
  composerErrors = {},
  onDismissComposerError = () => undefined,
}: TransferStationProps) {
  const controller = useTransferStationController(binding);
  const position = useTransferStationPosition();
  const addFailure = binding.state.addFailure ?? controller.localAddFailure;
  const itemCount = binding.state.items.length;
  const capabilityUnavailable = binding.state.loadFailure?.code === "transfer_station_unavailable";
  const visible = !capabilityUnavailable && (
    itemCount > 0
    || controller.sourceDragActive
    || controller.acceptingCount > 0
    || addFailure !== null
    || binding.state.loadFailure !== null
  );
  const popoverOpen = controller.open && itemCount > 0;
  useOverlayOcclusionRegistration(popoverOpen);
  if (!visible) return null;
  const preparing = binding.state.items.some((item) => item.status === "preparing");
  return (
    <CatalystPopover.Root
      onOpenChange={(nextOpen) => controller.setOpen(itemCount > 0 && nextOpen)}
      open={popoverOpen}
    >
      <motion.div
        className={`transfer-station${controller.dropActive ? " is-drop-active" : ""}`}
        drag
        dragElastic={0}
        dragMomentum={false}
        onDrag={() => {
          controller.markMovement();
          position.clamp();
        }}
        onDragEnd={() => {
          position.clamp();
          position.persist();
          controller.finishMovement();
        }}
        onDragStart={controller.markMovementStart}
        ref={position.rootRef}
        style={{ x: position.x, y: position.y }}
      >
        <CatalystPopover.Trigger
          render={(
            <TransferStationTrigger
              acceptingCount={controller.acceptingCount}
              count={itemCount}
              dropTargetProps={{
                onDragEnter: controller.onDragEnter,
                onDragLeave: controller.onDragLeave,
                onDragOver: controller.onDragOver,
                onDrop: controller.onDrop,
              }}
              dropActive={controller.dropActive}
              onMovementClickCapture={controller.suppressTriggerClickAfterMovement}
              preparing={preparing}
            />
          )}
        />
        {addFailure ? (
          <span className="transfer-station-drop-error">
            <ErrorNotice compact context="放入中转站失败" failure={addFailure} />
            <button
              aria-label="关闭接收错误"
              onClick={controller.dismissAcceptanceError}
              type="button"
            >×</button>
          </span>
        ) : null}
        {binding.state.loadFailure ? (
          <span className="transfer-station-drop-error">
            <ErrorNotice compact context="中转站加载失败" failure={binding.state.loadFailure} />
            <button
              aria-label="关闭加载错误"
              onClick={() => binding.actions.dismissFailure("load")}
              type="button"
            >×</button>
          </span>
        ) : null}
        <TransferStationPopover
          anchor={position.rootRef}
          binding={binding}
          composerErrors={composerErrors}
          key={binding.authorityKey ?? "transfer-station"}
          onDismissComposerError={onDismissComposerError}
          open={popoverOpen}
        />
      </motion.div>
    </CatalystPopover.Root>
  );
}
