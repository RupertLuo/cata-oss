import { Check, CircleSlash } from "lucide-react";
import {
  useEffect,
  useState,
} from "react";

import type { ReasoningEffort } from "../../local-backend/contracts";
import { recordFailure } from "../../platform/error-diagnostics";
import { CURRENT_FLASH_MODEL_ID, isLegacyFlashModelId } from "../../state/model-selection-policy";
import type { ReadyModelSelection } from "../../state/workbench-store";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import {
  productModelPresentation,
  reasoningEffortLabel,
  reasoningEffortsForModel,
  resolveReasoningEffortForModel,
} from "../model-selection/product-models";

export interface ModelReasoningControlsProps {
  disabled?: boolean;
  models: ReadyModelSelection[];
  modelId: string | null;
  reasoningEffort: ReasoningEffort;
  onModelChange(modelId: string, reasoningEffort: ReasoningEffort): Promise<unknown> | unknown;
  onReasoningEffortChange(effort: ReasoningEffort, source: "model" | "user"): void;
  onOpenProviderSettings(): void;
  preserveInitialReasoningEffort?: boolean;
  showModel?: boolean;
  showReasoning?: boolean;
}

const MENU_GAP = 9;
const MODEL_MENU_WIDTH = 260;
const REASONING_MENU_WIDTH = 118;

export function ModelReasoningControls({
  disabled = false,
  models,
  modelId,
  reasoningEffort,
  onModelChange,
  onReasoningEffortChange,
  onOpenProviderSettings,
  preserveInitialReasoningEffort = false,
  showModel = true,
  showReasoning = true,
}: ModelReasoningControlsProps) {
  const [activeMenu, setActiveMenu] = useState<"model" | "reasoning" | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [pendingModelId, setPendingModelId] = useState<string | null>(null);
  const [modelSafeAction, setModelSafeAction] = useState<string | null>(null);
  const productModels = models.filter(model => !isLegacyFlashModelId(model.modelId));
  // Resolve historical IDs against the full catalog without changing the task.
  const selectedModel = models.find((model) => model.modelId === modelId) ?? null;
  const presentedModel = productModels.find(
    (model) => model.modelId === (pendingModelId ?? modelId),
  ) ?? selectedModel;
  const selectedPresentation = presentedModel
    ? productModelPresentation(presentedModel)
    : null;
  const reasoningEfforts = reasoningEffortsForModel(selectedModel);
  const menuModelId = modelId && isLegacyFlashModelId(modelId)
    && productModels.some(model => model.modelId === CURRENT_FLASH_MODEL_ID)
    ? CURRENT_FLASH_MODEL_ID : modelId;

  useEffect(() => {
    if (preserveInitialReasoningEffort && !selectedModel) return;
    const next = resolveReasoningEffortForModel(selectedModel, reasoningEffort);
    if (reasoningEffort !== next) onReasoningEffortChange(next, "model");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModel?.modelId]);

  const changeModel = async (nextModelId: string) => {
    if (modelBusy || nextModelId === modelId) return;
    setPendingModelId(nextModelId);
    setModelBusy(true);
    setModelSafeAction(null);
    try {
      const nextModel = productModels.find((model) => model.modelId === nextModelId) ?? null;
      await onModelChange(
        nextModelId,
        resolveReasoningEffortForModel(nextModel, reasoningEffort),
      );
    } catch (error) {
      recordFailure("composer.model.change", error);
      setModelSafeAction(modelChangeAction(error));
    } finally {
      setPendingModelId(null);
      setModelBusy(false);
    }
  };
  const reasoningControl = showReasoning ? (
    <CatalystMenu.Root
      onOpenChange={(open) => setActiveMenu(open ? "reasoning" : null)}
      open={activeMenu === "reasoning"}
    >
      <span className="reasoning-selection">
      <CatalystMenu.Trigger
        aria-expanded={activeMenu === "reasoning"}
        aria-label={`思考深度：${reasoningEffortLabel(reasoningEffort)}`}
        className="reasoning-trigger"
        data-fixed={reasoningEfforts.length <= 1 || undefined}
        disabled={disabled || modelBusy || reasoningEfforts.length <= 1}
        title={reasoningEfforts.length <= 1
          ? `当前模型固定为${reasoningEffortLabel(reasoningEffort)}思考深度`
          : undefined}
      >
        {reasoningEffortLabel(reasoningEffort)}
        {reasoningEfforts.length > 1 ? (
          <span aria-hidden="true" className="reasoning-chevron">⌄</span>
        ) : null}
      </CatalystMenu.Trigger>
      <CatalystMenu.Portal>
        <CatalystMenu.Positioner align="end" sideOffset={MENU_GAP}>
          <CatalystMenu.Popup
            aria-label="选择思考深度"
            className="reasoning-menu"
            style={{ width: REASONING_MENU_WIDTH }}
          >
            <CatalystMenu.RadioGroup
              onValueChange={(effort: ReasoningEffort) => {
                onReasoningEffortChange(effort, "user");
                setActiveMenu(null);
              }}
              value={reasoningEffort}
            >
              {reasoningEfforts.map((effort) => (
                <CatalystMenu.RadioItem closeOnClick key={effort} value={effort}>
                  <span>{reasoningEffortLabel(effort)}</span>
                  {reasoningEffort === effort ? (
                    <Check aria-hidden="true" size={14} />
                  ) : null}
                </CatalystMenu.RadioItem>
              ))}
            </CatalystMenu.RadioGroup>
          </CatalystMenu.Popup>
        </CatalystMenu.Positioner>
      </CatalystMenu.Portal>
    </span>
    </CatalystMenu.Root>
  ) : null;

  if (showModel && (!modelId || !selectedPresentation)) {
    return (
      <span aria-label="模型不可用" className="model-unavailable" role="img">
        <CircleSlash aria-hidden="true" size={15} />
      </span>
    );
  }

  if (!showModel) {
    if (!reasoningControl) return null;
    return (
      <span className="model-selection">
        {reasoningControl}
      </span>
    );
  }
  if (!selectedPresentation) {
    return (
      <span aria-label="模型不可用" className="model-unavailable" role="img">
        <CircleSlash aria-hidden="true" size={15} />
      </span>
    );
  }

  return (
    <span className="model-selection">
      <span className="model-capsule">
        <CatalystMenu.Root
          onOpenChange={(open) => setActiveMenu(open ? "model" : null)}
          open={activeMenu === "model"}
        >
          <CatalystMenu.Trigger
          aria-expanded={activeMenu === "model"}
          aria-label={`当前模型：${selectedPresentation.name}`}
          className="model-trigger"
          disabled={disabled || modelBusy || productModels.length === 0}
        >
          <span aria-hidden="true" className="model-mark" />
          <strong>{selectedPresentation.name}</strong>
          <span aria-hidden="true" className="model-chevron">⌄</span>
          </CatalystMenu.Trigger>
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner align="end" sideOffset={MENU_GAP}>
              <CatalystMenu.Popup
                aria-label="选择模型"
                className="model-menu"
                style={{ width: MODEL_MENU_WIDTH }}
              >
                <CatalystMenu.RadioGroup
                  onValueChange={(nextModelId: string) => {
                    setActiveMenu(null);
                    void changeModel(nextModelId);
                  }}
                  value={menuModelId}
                >
                  {productModels.map((model) => {
                    const presentation = productModelPresentation(model)!;
                    const current = model.modelId === menuModelId;
                    return (
                      <CatalystMenu.RadioItem
                        aria-label={`${presentation.name}，${presentation.description}`}
                        closeOnClick
                        key={model.modelId}
                        value={model.modelId}
                      >
                        <span>
                          <strong>{presentation.name}</strong>
                          <small>{presentation.description}</small>
                        </span>
                        {current ? <Check aria-hidden="true" size={16} /> : null}
                      </CatalystMenu.RadioItem>
                    );
                  })}
                </CatalystMenu.RadioGroup>
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>
        {reasoningControl}
      </span>
      {modelBusy ? <span className="model-change-status" role="status">正在切换模型…</span> : null}
      {modelSafeAction ? (
        <span className="model-change-error" role="alert">{modelSafeAction}</span>
      ) : null}
    </span>
  );
}

function modelChangeAction(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "runtime_request_failed" || error.code === "request_failed") {
      return "模型切换失败，请稍后重试。";
    }
    if (error.code === "runtime_degraded" || error.code === "network_unavailable") {
      return "Runtime 正在重连，请稍后重试。";
    }
  }
  return typeof error === "object" && error !== null && "action" in error
    && typeof error.action === "string"
    ? error.action
    : "请刷新 Provider 后重试。";
}
