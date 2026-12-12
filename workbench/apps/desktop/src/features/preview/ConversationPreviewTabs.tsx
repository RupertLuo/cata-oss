// Boundary: accessible preview-file tabs above the active document viewer.

import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FolderOpen,
  X,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";

import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { FileTypeIcon } from "../files/FileTypeIcon";
import { DocumentPreview } from "./DocumentPreview";
import type { CataOfficeCloseRequest } from "../../platform/CataOfficeEditorPreview";
import type { FilePreviewTarget } from "./preview-format";
import type { ConversationPreviewTabsController } from "./useConversationPreviewTabs";
import { usePreviewTabScroll } from "./usePreviewTabScroll";
import "./conversation-preview-tabs.css";

export interface ConversationPreviewTabsProps {
  controller: ConversationPreviewTabsController;
  refreshContext?: string;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  onOpenWithDefault: (target: FilePreviewTarget) => void;
  reloadKey?: number;
  additionalTabs?: {
    key: string;
    title: string;
    icon: ReactNode;
    onActivate: () => void;
    onClose: () => void;
  }[];
  activeAdditionalKey?: string;
  additionalPanel?: ReactNode;
  tabActions?: ReactNode;
  onActivateFile?: () => void;
  onOpenFiles?: () => void;
}

type TabContextMenu = {
  key: string;
  x: number;
  y: number;
};

export function ConversationPreviewTabs({
  controller,
  refreshContext,
  onOpenFilePath,
  onOpenWithDefault,
  reloadKey,
  additionalTabs = [],
  activeAdditionalKey,
  additionalPanel,
  tabActions,
  onActivateFile,
  onOpenFiles,
}: ConversationPreviewTabsProps) {
  const [contextMenu, setContextMenu] = useState<TabContextMenu | null>(null);
  const activeKey =
    activeAdditionalKey ?? controller.activeKey ?? "empty-preview";
  const tabScroll = usePreviewTabScroll(
    activeKey,
    controller.tabs.length + additionalTabs.length,
  );
  const closeRequestsRef = useRef(new Map<string, CataOfficeCloseRequest>());
  const closingRef = useRef(false);
  const setCloseRequest = useCallback(
    (key: string, request: CataOfficeCloseRequest | null) => {
      if (request) closeRequestsRef.current.set(key, request);
      else closeRequestsRef.current.delete(key);
    },
    [],
  );
  const requestTabClose = useCallback(
    async (keys: readonly string[], close: () => void) => {
      if (closingRef.current) return;
      closingRef.current = true;
      try {
        const requests = [...new Set(keys)]
          .map((key) => closeRequestsRef.current.get(key))
          .filter(
            (request): request is CataOfficeCloseRequest =>
              request !== undefined,
          );
        if (requests.length > 0) {
          // One Main-process transaction is required here. Closing shared
          // leases one at a time defers the dirty prompt until after React has
          // already removed every tab, leaving an invisible orphan editor.
          if (
            !(await requests[0].closeMany(
              requests.map((request) => request.leaseId),
            ))
          ) {
            return;
          }
        }
        close();
      } finally {
        closingRef.current = false;
      }
    },
    [],
  );
  const contextMenuAnchor = useMemo(
    () => ({
      getBoundingClientRect: () =>
        DOMRect.fromRect({
          height: 0,
          width: 0,
          x: contextMenu?.x ?? 0,
          y: contextMenu?.y ?? 0,
        }),
    }),
    [contextMenu?.x, contextMenu?.y],
  );

  return (
    <div className="conversation-preview-tabs">
      <CatalystTabs.Root
        onValueChange={(key) => {
          const extra = additionalTabs.find((tab) => tab.key === key);
          if (extra) extra.onActivate();
          else {
            controller.activate(key);
            onActivateFile?.();
          }
        }}
        value={activeKey}
      >
        <div className="conversation-preview-tab-strip">
          {tabScroll.edges.left || tabScroll.edges.right ? (
            <button
              aria-label="向左滚动文件标签"
              className="conversation-preview-tab-scroll"
              disabled={!tabScroll.edges.left}
              onClick={() => tabScroll.scrollPage(-1)}
              type="button"
            >
              <ChevronLeft aria-hidden="true" size={14} />
            </button>
          ) : null}
          <CatalystTabs.List
            {...tabScroll.listProps}
            activateOnFocus
            aria-label="工作区标签页"
            className="conversation-preview-tab-list"
          >
            {!controller.tabs.length && !additionalTabs.length ? (
              <CatalystTabs.Tab
                className="conversation-preview-tab"
                value="empty-preview"
              >
                <FolderOpen size={16} aria-hidden="true" />
                打开文件
              </CatalystTabs.Tab>
            ) : null}
            {controller.tabs.map((tab) => (
              <div className="conversation-preview-tab-item" key={tab.key}>
                <CatalystTabs.Tab
                  aria-label={tab.target.name}
                  className="conversation-preview-tab"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    controller.activate(tab.key);
                    onActivateFile?.();
                    setContextMenu({
                      key: tab.key,
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                  title={tab.target.name}
                  value={tab.key}
                >
                  <FileTypeIcon kind="file" name={tab.target.name} />
                  <span>{tab.target.name}</span>
                </CatalystTabs.Tab>
                <button
                  aria-label={`关闭 ${tab.target.name}`}
                  className="conversation-preview-tab-close"
                  onClick={(event) => {
                    event.stopPropagation();
                    void requestTabClose([tab.key], () =>
                      controller.close(tab.key),
                    );
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  type="button"
                >
                  <X aria-hidden="true" size={12} />
                </button>
              </div>
            ))}
            {additionalTabs.map((tab) => (
              <div className="conversation-preview-tab-item" key={tab.key}>
                <CatalystTabs.Tab
                  className="conversation-preview-tab"
                  value={tab.key}
                  title={tab.title}
                >
                  {tab.icon}
                  <span>{tab.title}</span>
                </CatalystTabs.Tab>
                <button
                  className="conversation-preview-tab-close"
                  type="button"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={tab.onClose}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </CatalystTabs.List>
          {tabScroll.edges.left || tabScroll.edges.right ? (
            <button
              aria-label="向右滚动文件标签"
              className="conversation-preview-tab-scroll"
              disabled={!tabScroll.edges.right}
              onClick={() => tabScroll.scrollPage(1)}
              type="button"
            >
              <ChevronRight aria-hidden="true" size={14} />
            </button>
          ) : null}
          <div className="conversation-preview-tab-actions">{tabActions}</div>
        </div>
        {!activeAdditionalKey && controller.activeTab ? (
          <button
            aria-label="用默认应用打开文件"
            className="conversation-preview-open-default"
            onClick={() => onOpenWithDefault(controller.activeTab!.target)}
            type="button"
          >
            <ExternalLink aria-hidden="true" size={14} /> 用默认应用打开
          </button>
        ) : null}
        {!controller.tabs.length && !activeAdditionalKey ? (
          <div className="conversation-preview-empty">
            <FolderOpen size={36} aria-hidden="true" />
            <strong>打开文件</strong>
            <span>从工作区目录中选择文件</span>
            {onOpenFiles ? (
              <button type="button" onClick={onOpenFiles}>
                浏览文件
              </button>
            ) : null}
          </div>
        ) : null}
        {controller.tabs.map((tab) => (
          <CatalystTabs.Panel
            className="conversation-preview-viewer"
            keepMounted
            key={tab.key}
            value={tab.key}
          >
            <DocumentPreview
              refreshContext={refreshContext}
              active={!activeAdditionalKey && tab.key === controller.activeKey}
              initialScrollTop={tab.scrollTop}
              onCloseRequestChange={(request) =>
                setCloseRequest(tab.key, request)
              }
              onOpenFilePath={onOpenFilePath}
              onOpenWithDefault={onOpenWithDefault}
              onScrollChange={(top) => controller.setScrollTop(tab.key, top)}
              reloadKey={reloadKey}
              target={tab.target}
            />
          </CatalystTabs.Panel>
        ))}
        {additionalPanel ? (
          <CatalystTabs.Panel
            className="right-panel-tab-panel"
            keepMounted
            value={activeAdditionalKey ?? "inactive-additional-preview"}
          >
            {additionalPanel}
          </CatalystTabs.Panel>
        ) : null}
      </CatalystTabs.Root>
      {contextMenu ? (
        <CatalystMenu.Root
          onOpenChange={(open) => {
            if (!open) setContextMenu(null);
          }}
          open
        >
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner
              align="start"
              anchor={contextMenuAnchor}
              positionMethod="fixed"
              sideOffset={0}
            >
              <CatalystMenu.Popup
                aria-label="预览标签操作"
                className="conversation-preview-tab-menu"
                finalFocus={false}
              >
                <CatalystMenu.Item
                  onClick={() =>
                    void requestTabClose([contextMenu.key], () =>
                      controller.close(contextMenu.key),
                    )
                  }
                >
                  关闭
                </CatalystMenu.Item>
                <CatalystMenu.Item
                  onClick={() =>
                    void requestTabClose(
                      controller.tabs
                        .filter((tab) => tab.key !== contextMenu.key)
                        .map((tab) => tab.key),
                      () => controller.closeOthers(contextMenu.key),
                    )
                  }
                >
                  关闭其他
                </CatalystMenu.Item>
                <CatalystMenu.Item
                  onClick={() =>
                    void requestTabClose(
                      controller.tabs.map((tab) => tab.key),
                      controller.closeAll,
                    )
                  }
                >
                  关闭全部
                </CatalystMenu.Item>
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>
      ) : null}
    </div>
  );
}
