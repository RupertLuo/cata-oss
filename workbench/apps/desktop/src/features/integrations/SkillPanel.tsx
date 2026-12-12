// Boundary: private Skill enablement and thread-default presentation.

import type {
  IntegrationCatalogResource,
  SkillReference,
  ThreadSkillDefaultsResource,
} from "../../local-backend/contracts";
import type { IntegrationMutationStatus } from "../../state/workbench-store";
import { CatalystCheckbox } from "../../ui/components/form/CatalystCheckbox";
import { LoadingView } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import type { IntegrationConfirmation } from "./IntegrationConfirmationDialog";
import {
  validSkillDefault,
} from "./integration-policy";

export interface SkillPanelProps {
  resourceId?: string;
  activeThreadId: string | null;
  catalog: IntegrationCatalogResource | null;
  mutations: Record<string, IntegrationMutationStatus>;
  onConfirm: (confirmation: IntegrationConfirmation) => void;
  onDefaultChange: (skill: SkillReference, selected: boolean) => void;
  onInvalidDefaultRemove: (skill: SkillReference) => void;
  skillDefaults: ThreadSkillDefaultsResource | null;
  threadRefreshing: boolean;
}

export function SkillPanel({
  resourceId,
  activeThreadId,
  catalog,
  mutations,
  onConfirm,
  onDefaultChange,
  onInvalidDefaultRemove,
  skillDefaults,
  threadRefreshing,
}: SkillPanelProps) {
  if (!catalog) return <LoadingView label="正在加载技能目录" variant="region" />;
  const hasInvalidDefaults = skillDefaults?.skills.some(
    (skill) => !validSkillDefault(skill, catalog),
  ) ?? false;
  return (
    <div className="integration-card-list">
      {catalog.skills.filter((skill) => !resourceId || skill.id === resourceId).map((skill) => {
        const resourceKey = `skill:${skill.id}`;
        const mutation = mutations[resourceKey];
        const selected = skillDefaults?.skills.some((candidate) => (
          candidate.id === skill.id && candidate.version === skill.version
        )) ?? false;
        return (
          <article aria-label={skill.displayName} className="integration-card" key={`${skill.id}@${skill.version}`}>
            <div className="integration-card-heading">
              <div>
                <h2>{skill.displayName}</h2>
                <p>{skill.description}</p>
              </div>
              <span className="integration-badge">{skill.enabled ? "已启用" : "已禁用"}</span>
            </div>
            <p>{skill.source === "local" ? "本地 Skill · 按任务需要使用" : `${skill.explicitOnly ? "仅显式选择" : "可设为对话默认"} · ${skill.version}`}</p>
            <label className="integration-check">
              <CatalystCheckbox.Root
                checked={selected}
                disabled={
                  (!selected && (skill.explicitOnly || !skill.enabled))
                  || !activeThreadId
                  || !skillDefaults
                  || hasInvalidDefaults
                  || threadRefreshing
                  || isPending(mutations, `skillDefaults:${activeThreadId}`)
                }
                onCheckedChange={(checked) => onDefaultChange({ id: skill.id, version: skill.version }, checked)}
              >
                <CatalystCheckbox.Indicator />
              </CatalystCheckbox.Root>
              默认使用 {skill.displayName}
            </label>
            <MutationFailure status={mutation} />
            <div className="integration-card-actions">
              <button
                className="secondary-button"
                disabled={mutation?.status === "pending"}
                onClick={() => onConfirm({
                  action: (actions) => actions.onSetSkillEnabled(skill.id, !skill.enabled),
                  confirmLabel: skill.enabled ? "确认禁用" : "确认启用",
                  description: skill.enabled
                    ? "禁用后，该 Skill 不再可用于新任务。"
                    : "启用后，该 Skill 可由 Cata 会话使用。",
                  title: `${skill.enabled ? "禁用" : "启用"} ${skill.displayName}`,
                })}
                type="button"
              >
                {skill.enabled ? `禁用 ${skill.displayName}` : `启用 ${skill.displayName}`}
              </button>
            </div>
          </article>
        );
      })}
      {activeThreadId && skillDefaults ? (
        <UnavailableSkillDefaults
          catalog={catalog}
          disabled={threadRefreshing || isPending(mutations, `skillDefaults:${activeThreadId}`)}
          onRemove={onInvalidDefaultRemove}
          skills={skillDefaults.skills}
        />
      ) : null}
    </div>
  );
}

function UnavailableSkillDefaults({
  catalog,
  disabled,
  onRemove,
  skills,
}: {
  catalog: IntegrationCatalogResource;
  disabled: boolean;
  onRemove: (skill: SkillReference) => void;
  skills: SkillReference[];
}) {
  const unavailable = skills.filter((skill) => !validSkillDefault(skill, catalog));
  if (unavailable.length === 0) return null;
  return (
    <article aria-label="不可用默认 Skills" className="integration-card integration-policy-card">
      <h2>不可用默认 Skills</h2>
      <p>这些默认项已不在当前受控 catalog 中，只能移除。</p>
      {unavailable.map((skill) => (
        <label className="integration-check" key={`${skill.id}@${skill.version}`}>
          <CatalystCheckbox.Root
            checked
            disabled={disabled}
            onCheckedChange={() => onRemove(skill)}
          >
            <CatalystCheckbox.Indicator />
          </CatalystCheckbox.Root>
          移除不可用默认 Skill {skill.id} {skill.version}
        </label>
      ))}
    </article>
  );
}

function MutationFailure({ status }: { status?: IntegrationMutationStatus }) {
  return status?.status === "failed"
    ? <ErrorNotice compact context="技能操作失败" failure={status.failure} />
    : null;
}

function isPending(
  mutations: Record<string, IntegrationMutationStatus>,
  key: string,
): boolean {
  return mutations[key]?.status === "pending";
}
