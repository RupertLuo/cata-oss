import { useEffect, useState } from "react";

import type { ReasoningEffort } from "../../../local-backend/contracts";
import { recordFailure } from "../../../platform/error-diagnostics";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type { MeetingGenerateRequest, MinuteKind } from "../../../local-backend/meeting";
import type { ReadyModelSelection } from "../../../state/workbench-store";
import { CatalystCheckbox } from "../../../ui/components/form/CatalystCheckbox";
import { CatalystTextarea } from "../../../ui/components/form/CatalystTextarea";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { ModelReasoningControls } from "../../composer/ModelReasoningControls";
import { defaultReasoningEffortForModel } from "../../model-selection/product-models";

const OUTPUTS: Array<{
  description: string;
  kind: MinuteKind;
  label: string;
}> = [
  { kind: "detailed", label: "详细版", description: "完整保留讨论脉络、结论和待办" },
  { kind: "brief", label: "精简版", description: "聚焦核心结论和后续行动" },
  { kind: "redacted", label: "脱敏版", description: "适合对外流转，隐去敏感信息" },
];

export function MeetingGenerationForm({
  canGenerate = true,
  generatedKinds = [],
  modelId,
  models,
  onCancel,
  onGenerate,
  onModelChange,
  onOpenProviderSettings,
}: {
  canGenerate?: boolean;
  generatedKinds?: readonly MinuteKind[];
  modelId: string | null;
  models: ReadyModelSelection[];
  onCancel?: () => void;
  onGenerate(request: MeetingGenerateRequest): Promise<unknown> | unknown;
  onModelChange(
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | unknown;
  onOpenProviderSettings(): void;
}) {
  const selectedModel = models.find((model) => model.modelId === modelId) ?? null;
  const generatedKey = generatedKinds.join("|");
  const generated = new Set(generatedKinds);
  const [selectedKinds, setSelectedKinds] = useState<MinuteKind[]>(
    () => defaultSelection(generated),
  );
  const [prompt, setPrompt] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    () => defaultReasoningEffortForModel(selectedModel),
  );
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  useEffect(() => {
    setReasoningEffort(defaultReasoningEffortForModel(selectedModel));
  }, [selectedModel]);
  useEffect(() => {
    setSelectedKinds(defaultSelection(new Set(generatedKinds)));
  }, [generatedKey]);

  const toggle = (kind: MinuteKind) => {
    if (generated.has(kind)) return;
    setSelectedKinds((current) => {
      if (!current.includes(kind)) return [...current, kind];
      if (current.length === 1) return current;
      return current.filter((item) => item !== kind);
    });
  };
  const submit = async () => {
    if (!modelId || submitting) return;
    setSubmitting(true);
    setFailure(null);
    try {
      await onGenerate({
        outputs: selectedKinds,
        prompt: prompt.trim(),
        modelId,
        reasoningEffort,
      });
    } catch (error) {
      recordFailure("meeting.generation.start", error);
      setFailure(toAppFailure(error, {
        status: null,
        code: "meeting_generation_failed",
        message: "会议纪要未能开始生成。",
        action: "请稍后重试。",
        retryable: null,
        diagnostic: null,
      }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section aria-label="生成会议纪要" className="meeting-generation">
      <header>
        <div>
          <small>AI 会议纪要</small>
          <h3>选择要生成的版本</h3>
        </div>
        <span className="meeting-generation-header-actions">
          <span>支持多选，至少选择一种；最终只交付所选版本</span>
          {onCancel ? (
            <button
              className="secondary-button compact"
              disabled={submitting}
              onClick={onCancel}
              type="button"
            >
              返回文件列表
            </button>
          ) : null}
        </span>
      </header>
      <div className="meeting-output-grid">
        {OUTPUTS.map((output) => {
          const selected = selectedKinds.includes(output.kind);
          const alreadyGenerated = generated.has(output.kind);
          return (
            <label
              className={selected || alreadyGenerated ? "is-selected" : undefined}
              key={output.kind}
            >
              <CatalystCheckbox.Root
                aria-label={output.label}
                checked={selected || alreadyGenerated}
                disabled={alreadyGenerated}
                onCheckedChange={() => toggle(output.kind)}
              >
                <CatalystCheckbox.Indicator />
              </CatalystCheckbox.Root>
              <span aria-hidden="true">
                <strong>{output.label}</strong>
                <small>{alreadyGenerated ? "已生成" : output.description}</small>
              </span>
            </label>
          );
        })}
      </div>
      <label className="meeting-prompt">
        <span>补充要求（可选）</span>
        <CatalystTextarea
          maxLength={16_000}
          onChange={(event) => setPrompt(event.currentTarget.value)}
          placeholder="例如：突出待办、负责人和截止时间"
          rows={4}
          value={prompt}
        />
      </label>
      <footer>
        <ModelReasoningControls
          disabled={submitting}
          modelId={modelId}
          models={models}
          onModelChange={onModelChange}
          onOpenProviderSettings={onOpenProviderSettings}
          onReasoningEffortChange={setReasoningEffort}
          reasoningEffort={reasoningEffort}
        />
        <button
          className="primary-button"
          disabled={!canGenerate || !modelId || selectedKinds.length === 0 || submitting}
          onClick={() => void submit()}
          type="button"
        >
          {submitting ? "正在提交…" : "生成会议纪要"}
        </button>
      </footer>
      {failure ? <ErrorNotice compact context="会议纪要生成失败" failure={failure} /> : null}
    </section>
  );
}

function defaultSelection(generated: ReadonlySet<MinuteKind>): MinuteKind[] {
  const missing = OUTPUTS.find((output) => !generated.has(output.kind));
  return missing ? [missing.kind] : [];
}
