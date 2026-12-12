// One tab bar for document previews and native browser pages; session owners remain separate.

import {
  FolderOpen,
  Globe2,
  Maximize2,
  Minimize2,
  Plus,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { ConversationPreviewTabs } from "../preview/ConversationPreviewTabs";
import type { ConversationPreviewTabsController } from "../preview/useConversationPreviewTabs";
import type { FilePreviewTarget } from "../preview/preview-format";
import { DockedSidePanel } from "../../ui/patterns/docked-panel/DockedPanel";
import { useDockedPanelMeasurements } from "../../ui/patterns/docked-panel/useDockedPanelMeasurements";
import { BrowserViewport } from "./browser/BrowserHostSurface";
import { useBrowserController } from "./browser/useBrowserController";
import {
  maximumPanelWidth,
  readPanelWidth,
  storePanelWidth,
} from "./panel-width";
import type { AuxiliaryPanelMode } from "./useAuxiliaryPanel";
import "./right-side-panel.css";

export interface AuxiliaryContentPanelProps {
  conversationId: string | null;
  mode: AuxiliaryPanelMode;
  onClose: () => void;
  onModeChange: (mode: AuxiliaryPanelMode) => void;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  previewController: ConversationPreviewTabsController;
  onOpenWithDefault: (target: FilePreviewTarget) => void;
  onOpenFiles?: () => void;
  reloadKey?: number;
  refreshContext?: string;
}

export function AuxiliaryContentPanel({
  conversationId,
  mode,
  onClose,
  onModeChange,
  onOpenFilePath,
  previewController,
  onOpenWithDefault,
  onOpenFiles,
  reloadKey,
  refreshContext,
}: AuxiliaryContentPanelProps) {
  const browser = useBrowserController(
    conversationId,
    true,
    mode === "browser",
  );
  const { compactLayout, panelRef, workspaceWidth } =
    useDockedPanelMeasurements(() => window.innerWidth);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!maximized) return;
    const restore = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented)
        setMaximized(false);
    };
    window.addEventListener("keydown", restore);
    return () => window.removeEventListener("keydown", restore);
  }, [maximized]);
  const panelMaximum = maximumPanelWidth(workspaceWidth);
  const persistWidth = useCallback(
    (width: number) => storePanelWidth(width, panelMaximum),
    [panelMaximum],
  );

  return (
    <DockedSidePanel
      aria-label="辅助面板"
      className={`right-side-panel${compactLayout ? " is-compact" : ""}${maximized ? " is-maximized" : ""}`}
      defaultWidth={readPanelWidth(panelMaximum)}
      maxWidth={panelMaximum}
      minWidth={420}
      onWidthChange={persistWidth}
      open
      panelRef={panelRef}
      resizeDisabled={compactLayout || maximized}
      resizeLabel="调整辅助面板宽度"
    >
      <ConversationPreviewTabs
        refreshContext={refreshContext}
        controller={previewController}
        onOpenFilePath={onOpenFilePath}
        onOpenWithDefault={onOpenWithDefault}
        onOpenFiles={onOpenFiles}
        reloadKey={reloadKey}
        onActivateFile={() => onModeChange("preview")}
        activeAdditionalKey={
          mode === "browser"
            ? `browser:${browser.pageId || "empty"}`
            : undefined
        }
        additionalTabs={
          browser.tabs.length
            ? browser.tabs.map((tab) => ({
                key: `browser:${tab.page}`,
                title: tab.title || tab.url || "新标签页",
                icon: <Globe2 size={15} aria-hidden="true" />,
                onActivate: () => {
                  onModeChange("browser");
                  void browser.changeTab("select", tab.page);
                },
                onClose: () => {
                  void browser.changeTab("close", tab.page).then((result) => {
                    if (result?.ok !== false && result?.sessions?.length === 0)
                      onModeChange("preview");
                  });
                },
              }))
            : mode === "browser"
              ? [
                  {
                    key: "browser:empty",
                    title: "浏览器",
                    icon: <Globe2 size={15} aria-hidden="true" />,
                    onActivate: () => onModeChange("browser"),
                    onClose: () => onModeChange("preview"),
                  },
                ]
              : []
        }
        additionalPanel={
          <BrowserViewport
            controller={browser}
            active={mode === "browser"}
            showTabs={false}
          />
        }
        tabActions={
          <>
            <CatalystMenu.Root>
              <CatalystMenu.Trigger
                className="right-panel-close"
                aria-label="新建工作区标签"
              >
                <Plus size={17} aria-hidden="true" />
              </CatalystMenu.Trigger>
              <CatalystMenu.Portal>
                <CatalystMenu.Positioner
                  side="bottom"
                  align="end"
                  sideOffset={6}
                >
                  <CatalystMenu.Popup
                    className="conversation-preview-tab-menu"
                    aria-label="打开工作区内容"
                  >
                    <CatalystMenu.Item
                      disabled={!onOpenFiles}
                      onClick={() => {
                        onModeChange("preview");
                        onOpenFiles?.();
                      }}
                    >
                      <FolderOpen size={16} aria-hidden="true" /> 文件
                    </CatalystMenu.Item>
                    <CatalystMenu.Item
                      disabled={!browser.browser}
                      onClick={() => {
                        onModeChange("browser");
                        void browser.changeTab("new");
                      }}
                    >
                      <Globe2 size={16} aria-hidden="true" /> 浏览器
                    </CatalystMenu.Item>
                    {previewController.tabs.length || browser.tabs.length ? (
                      <CatalystMenu.Separator />
                    ) : null}
                    {previewController.tabs.length || browser.tabs.length ? (
                      <div className="conversation-preview-tab-menu-label">
                        已打开
                      </div>
                    ) : null}
                    {previewController.tabs.slice(-5).map((tab) => (
                      <CatalystMenu.Item
                        key={tab.key}
                        onClick={() => {
                          previewController.activate(tab.key);
                          onModeChange("preview");
                        }}
                      >
                        {tab.target.name}
                      </CatalystMenu.Item>
                    ))}
                    {browser.tabs.slice(-5).map((tab) => (
                      <CatalystMenu.Item
                        key={tab.page}
                        onClick={() => {
                          onModeChange("browser");
                          void browser.changeTab("select", tab.page);
                        }}
                      >
                        {tab.title || tab.url || "新标签页"}
                      </CatalystMenu.Item>
                    ))}
                  </CatalystMenu.Popup>
                </CatalystMenu.Positioner>
              </CatalystMenu.Portal>
            </CatalystMenu.Root>
            <button
              aria-label={maximized ? "还原面板" : "最大化面板"}
              aria-pressed={maximized}
              className="right-panel-close"
              onClick={() => setMaximized((value) => !value)}
              type="button"
            >
              {maximized ? (
                <Minimize2 aria-hidden="true" size={15} />
              ) : (
                <Maximize2 aria-hidden="true" size={15} />
              )}
            </button>
            <button
              aria-label="关闭辅助面板"
              className="right-panel-close"
              onClick={onClose}
              type="button"
            >
              <X aria-hidden="true" size={15} />
            </button>
          </>
        }
      />
    </DockedSidePanel>
  );
}
