import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";
import { useMeasuredVirtualList } from "../../ui/hooks/useMeasuredVirtualList";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import {
  createTransferStationDisplayWindow,
  moveTransferStationDisplayWindow,
  reconcileTransferStationDisplayWindow,
  selectTransferStationDisplayItems,
  TRANSFER_STATION_PAGE_SIZE,
  transferStationPageCount,
} from "./display-window";
import type { TransferStationBinding } from "./types";
import { TransferStationItem } from "./TransferStationItem";

const ITEM_ESTIMATE = 56;

export function TransferStationPopover({
  anchor,
  binding,
  composerErrors,
  onDismissComposerError,
  open,
}: {
  anchor: RefObject<HTMLElement | null>;
  binding: TransferStationBinding;
  composerErrors: Readonly<Record<string, string>>;
  onDismissComposerError(itemId: string): void;
  open: boolean;
}) {
  const [confirmClear, setConfirmClear] = useState(false);
  const [storedWindow, setStoredWindow] = useState(() => (
    createTransferStationDisplayWindow(binding.state.items)
  ));
  const displayWindow = reconcileTransferStationDisplayWindow(
    storedWindow,
    binding.state.items,
  );
  const displayItems = selectTransferStationDisplayItems(
    displayWindow,
    binding.state.items,
  );
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const virtualList = useMeasuredVirtualList({
    enabled: open,
    estimateSize: ITEM_ESTIMATE,
    keys: displayItems.map((item) => item.id),
    listRef,
    overscan: 3,
    scrollRootRef,
  });
  const currentPage = Math.floor(displayWindow.anchorIndex / TRANSFER_STATION_PAGE_SIZE);
  const pageCount = transferStationPageCount(binding.state.items.length);

  useEffect(() => {
    setStoredWindow((current) => reconcileTransferStationDisplayWindow(
      current,
      binding.state.items,
    ));
  }, [binding.state.items]);

  useLayoutEffect(() => {
    if (!open || !scrollRootRef.current) return;
    scrollRootRef.current.scrollTop = 0;
    scrollRootRef.current.dispatchEvent(new Event("scroll"));
  }, [
    displayWindow.anchorId,
    displayWindow.anchorIndex,
    open,
  ]);

  if (!open) return null;
  return (
    <CatalystPopover.Portal>
      <CatalystPopover.Positioner
        align="end"
        anchor={anchor}
        side="left"
        sideOffset={12}
      >
        <CatalystPopover.Popup
          aria-label="中转站暂存内容"
          className="transfer-station-popover"
          id="transfer-station-popover"
          initialFocus={false}
        >
          <header className="transfer-station-popover-header">
            <span>
              <strong>中转站</strong>
              <small>{binding.state.items.length} 个暂存条目</small>
            </span>
            {confirmClear ? (
              <span className="transfer-station-clear-confirm">
                <small>确认清空？</small>
                <button
                  onClick={() => {
                    setConfirmClear(false);
                    void binding.actions.clear();
                  }}
                  type="button"
                >清空</button>
                <button onClick={() => setConfirmClear(false)} type="button">取消</button>
              </span>
            ) : (
              <button
                className="transfer-station-clear"
                onClick={() => setConfirmClear(true)}
                type="button"
              >清空</button>
            )}
          </header>
          {binding.state.clearFailure ? (
            <ErrorNotice compact context="清空中转站失败" failure={binding.state.clearFailure} />
          ) : null}
          <div className="transfer-station-list" ref={scrollRootRef}>
            <div className="transfer-station-list-content" ref={listRef}>
              <div
                aria-hidden="true"
                className="transfer-station-virtual-spacer"
                style={{ height: virtualList.window.before }}
              />
              {displayItems
                .slice(virtualList.window.start, virtualList.window.end)
                .map((item) => (
                  <div
                    className="transfer-station-virtual-item"
                    key={item.id}
                    ref={virtualList.itemRef(item.id)}
                  >
                    <TransferStationItem
                      composerError={composerErrors[item.id]}
                      item={item}
                      operationFailures={[
                        binding.state.removeFailures[item.id] ?? null,
                        binding.state.retryFailures[item.id] ?? null,
                        binding.state.resolveFailures[item.id] ?? null,
                      ].filter((failure) => failure !== null)}
                      onDismissComposerError={() => onDismissComposerError(item.id)}
                      onRemove={() => void binding.actions.remove(item.id)}
                      onRetry={() => void binding.actions.retry(item.id)}
                    />
                  </div>
                ))}
              <div
                aria-hidden="true"
                className="transfer-station-virtual-spacer"
                style={{ height: virtualList.window.after }}
              />
            </div>
          </div>
          <footer className="transfer-station-pagination">
            <button
              aria-label="中转站上一页"
              disabled={currentPage === 0}
              onClick={() => setStoredWindow(moveTransferStationDisplayWindow(
                displayWindow,
                binding.state.items,
                -1,
              ))}
              title="上一页"
              type="button"
            >
              <ChevronLeft aria-hidden="true" size={14} />
            </button>
            <small>{currentPage + 1} / {pageCount}</small>
            <button
              aria-label="中转站下一页"
              disabled={currentPage >= pageCount - 1}
              onClick={() => setStoredWindow(moveTransferStationDisplayWindow(
                displayWindow,
                binding.state.items,
                1,
              ))}
              title="下一页"
              type="button"
            >
              <ChevronRight aria-hidden="true" size={14} />
            </button>
          </footer>
        </CatalystPopover.Popup>
      </CatalystPopover.Positioner>
    </CatalystPopover.Portal>
  );
}
