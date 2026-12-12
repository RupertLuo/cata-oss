// Boundary: Workbench Renderer QuickStart workflow; composes released Skill references and delegates execution.

import { Zap } from "lucide-react";
import { useMemo, useState } from "react";

import type {
  CapabilityResource,
  PermissionMode,
  ReasoningEffort,
  SkillReference,
  ThreadStartOrigin,
  TurnAttachment,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { pickTurnAttachments } from "../../platform/turn-attachment-picker";
import type { ReadyModelSelection } from "../../state/workbench-store";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { Composer } from "../composer/Composer";
import type { DeliveryTemplateCatalog } from "../delivery-templates/DeliveryTemplatePicker";
import { composeLauncherPrompt } from "../thread-launch/launcher-prompt";
import { mergeLauncherSkills, resolveLauncherSkill } from "../thread-launch/launcher-skill";
import {
  QUICKSTART_STAGES,
  type LauncherProductDefinition,
  type LauncherStage,
} from "./launcher-catalog";
import {
  initialLauncherValues,
  selectedValueLines,
  validateLauncherValues,
  type LauncherValues,
} from "./launcher-model";
import "./launchers.css";

const QUICKSTART_ITEM_COUNT = QUICKSTART_STAGES.reduce(
  (total, candidate) => total + candidate.items.length,
  0,
);

export function LauncherPage({
  capabilities,
  deliveryTemplates,
  failure,
  models = [],
  onLaunch,
  onModelChange = () => undefined,
  onOpenProviderSettings = () => undefined,
  onPickAttachments = pickTurnAttachments,
  onPrewarm,
  selectedModelId = null,
}: {
  capabilities: CapabilityResource[];
  deliveryTemplates?: DeliveryTemplateCatalog;
  failure?: AppFailure | null;
  models?: ReadyModelSelection[];
  onLaunch: (
    origin: ThreadStartOrigin,
    modelId: string,
    prompt: string,
    skills: SkillReference[],
    attachments: TurnAttachment[],
    reasoningEffort: ReasoningEffort,
    permissionMode: PermissionMode,
  ) => Promise<void>;
  onModelChange?: (
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ) => Promise<unknown> | void;
  onOpenProviderSettings?: () => void;
  onPickAttachments?: () => Promise<TurnAttachment[]>;
  onPrewarm: (skills: SkillReference[]) => Promise<void>;
  selectedModelId?: string | null;
}) {
  const initialStage = QUICKSTART_STAGES[0];
  const initialLauncher = initialStage.items[0];
  const [stageId, setStageId] = useState(initialStage.id);
  const [selectedId, setSelectedId] = useState(initialLauncher.id);
  const [values, setValues] = useState<LauncherValues>(() => initialLauncherValues(initialLauncher));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [focusRevision, setFocusRevision] = useState(0);

  const stage = QUICKSTART_STAGES.find((candidate) => candidate.id === stageId) ?? initialStage;
  const selected = stage.items.find((candidate) => candidate.id === selectedId) ?? stage.items[0];
  const requiredSkill = useMemo(
    () => resolveLauncherSkill(selected.requiredSkillId, capabilities),
    [capabilities, selected.requiredSkillId],
  );
  const unavailable = selected.status === "ready" && !requiredSkill;
  const modelUnavailable = !selectedModelId || !models.some(
    (model) => model.modelId === selectedModelId,
  );

  const chooseStage = (nextStage: LauncherStage) => {
    const next = nextStage.items[0];
    setStageId(nextStage.id);
    setSelectedId(next.id);
    setValues(initialLauncherValues(next));
    setErrors({});
    setFocusRevision((current) => current + 1);
  };

  const chooseLauncher = (next: LauncherProductDefinition) => {
    if (next.status !== "ready") return;
    setSelectedId(next.id);
    setValues(initialLauncherValues(next));
    setErrors({});
    setFocusRevision((current) => current + 1);
  };

  const submit = async (
    userTask: string,
    selectedSkills: SkillReference[],
    attachments: TurnAttachment[],
    reasoningEffort: ReasoningEffort,
    permissionMode: PermissionMode,
  ) => {
    const nextErrors = validateLauncherValues(selected, values);
    setErrors(nextErrors);
    if (
      selected.status !== "ready"
      || !requiredSkill
      || !selectedModelId
      || Object.keys(nextErrors).length > 0
    ) {
      throw new Error("launcher_not_ready");
    }
    await onLaunch(
      { type: "quickstart", launcherId: selected.id },
      selectedModelId,
      composeLauncherPrompt({
        launcherTitle: selected.title,
        requiredSkillId: requiredSkill.id,
        selectedValueLines: selectedValueLines(selected, values),
        userTask,
      }),
      mergeLauncherSkills(requiredSkill, selectedSkills),
      attachments,
      reasoningEffort,
      permissionMode,
    );
  };

  return (
    <section aria-label="快速启动" className="launcher-page">
      {failure ? <ErrorNotice compact context="快速启动未完成" failure={failure} /> : null}
      <header className="launcher-page-header">
        <span className="launcher-page-icon"><Zap aria-hidden="true" size={20} /></span>
        <div>
          <span className="launcher-eyebrow">Cata QuickStart</span>
          <h1>工作快速启动台</h1>
          <p>一级市场投资机构工作台 · 4 个阶段，{QUICKSTART_ITEM_COUNT} 个启动事项</p>
        </div>
      </header>

      <nav aria-label="快速启动阶段" className="launcher-stage-grid">
        {QUICKSTART_STAGES.map((candidate) => (
          <button
            aria-pressed={candidate.id === stage.id}
            className="launcher-stage-card"
            key={candidate.id}
            onClick={() => chooseStage(candidate)}
            type="button"
          >
            <strong><span>{candidate.number}.</span>{candidate.title}</strong>
            <small>{candidate.summary}</small>
            <b>{candidate.items.filter((item) => item.status === "ready").length} 项</b>
          </button>
        ))}
      </nav>

      <div className="launcher-workspace">
        <aside
          aria-label={`${stage.title}启动事项`}
          className="launcher-ability-list"
          data-item-count={stage.items.length}
        >
          {stage.items.map((item, index) => (
            <button
              aria-pressed={item.id === selected.id}
              className="launcher-ability-card"
              disabled={item.status !== "ready"}
              key={item.id}
              onClick={() => chooseLauncher(item)}
              type="button"
            >
              <span className="launcher-ability-number">{stage.number}.{index + 1}</span>
              <span><strong>{item.title}</strong><small>{item.summary}</small></span>
              {item.status === "pending" ? <b>待接入</b> : null}
            </button>
          ))}
        </aside>

        <section className="launcher-detail">
          <div className="launcher-detail-scroll">
            <header className="launcher-detail-header">
              <div><h2>{selected.title}</h2></div>
            </header>

            {selected.parameters.map((parameter) => (
              <fieldset className="launcher-parameter" key={parameter.id}>
                <legend>{parameter.title}</legend>
                {parameter.kind === "select" ? (
                  <div className="launcher-option-grid" role="radiogroup">
                    {parameter.options.map((option) => (
                      <button
                        aria-checked={values[parameter.id] === option.id}
                        className="launcher-option-card"
                        disabled={option.disabled}
                        key={option.id}
                        onClick={() => {
                          setValues((current) => ({ ...current, [parameter.id]: option.id }));
                          setErrors((current) => ({ ...current, [parameter.id]: "" }));
                        }}
                        role="radio"
                        type="button"
                      >
                        <strong>{option.label}</strong>
                        <small>{option.description}</small>
                      </button>
                    ))}
                  </div>
                ) : (
                  <span className="launcher-year-range">
                    <input
                      aria-label={`${parameter.title}开始`}
                      max={parameter.maximum}
                      min={parameter.minimum}
                      onChange={(event) => setValues((current) => ({
                        ...current,
                        [parameter.id]: {
                          start: Number(event.currentTarget.value),
                          end: rangeValue(current[parameter.id])?.end
                            ?? Number(event.currentTarget.value),
                        },
                      }))}
                      type="number"
                      value={rangeValue(values[parameter.id])?.start ?? ""}
                    />
                    <span>至</span>
                    <input
                      aria-label={`${parameter.title}结束`}
                      max={parameter.maximum}
                      min={parameter.minimum}
                      onChange={(event) => setValues((current) => ({
                        ...current,
                        [parameter.id]: {
                          start: rangeValue(current[parameter.id])?.start
                            ?? Number(event.currentTarget.value),
                          end: Number(event.currentTarget.value),
                        },
                      }))}
                      type="number"
                      value={rangeValue(values[parameter.id])?.end ?? ""}
                    />
                  </span>
                )}
                {errors[parameter.id] ? (
                  <small className="launcher-error" role="alert">{errors[parameter.id]}</small>
                ) : null}
              </fieldset>
            ))}

            {selected.guidance ? (
              <p className="launcher-guidance">{selected.guidance}</p>
            ) : null}
            {unavailable ? (
              <p className="launcher-state is-error" role="alert">
                技能暂不可用：{selected.requiredSkillId}
              </p>
            ) : null}
            {modelUnavailable ? (
              <p className="launcher-state is-error" role="alert">
                当前模型不可用，请先在设置中配置模型服务。
              </p>
            ) : null}
            {selected.status === "pending" ? (
              <p className="launcher-state">该启动事项尚未接入。</p>
            ) : null}
          </div>

          <Composer
            capabilities={capabilities}
            deliveryTemplates={deliveryTemplates}
            disabled={selected.status !== "ready" || unavailable || modelUnavailable}
            focusRevision={focusRevision}
            initialPermissionMode="fullAccess"
            initialSkills={requiredSkill ? [requiredSkill] : []}
            lockedSkillIds={requiredSkill ? [requiredSkill.id] : []}
            models={models}
            onModelChange={onModelChange}
            onOpenProviderSettings={onOpenProviderSettings}
            onPickAttachments={onPickAttachments}
            onPrewarm={onPrewarm}
            onSend={submit}
            selectedModelId={selectedModelId}
            showContext={false}
            showSkillReadyStatus={false}
          />
        </section>
      </div>
    </section>
  );
}

function rangeValue(value: LauncherValues[string]) {
  return typeof value === "object" ? value : null;
}
