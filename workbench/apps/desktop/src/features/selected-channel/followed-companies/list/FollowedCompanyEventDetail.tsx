import { memo, type RefCallback } from "react";

import type { CompanyEventResource } from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { COMPANY_MODULE_LABELS } from "../detail/module-config";

const CHANGE_LABELS: Record<CompanyEventResource["changeKind"], string> = {
  added: "新增",
  removed: "移除",
  changed: "变更",
  decreased: "减少",
};

export interface FollowedCompanyEventGroup {
  key: string;
  companyName: string;
  module: CompanyEventResource["module"];
  runId: string;
  events: CompanyEventResource[];
}

export const FollowedCompanyEventDetail = memo(function FollowedCompanyEventDetail({
  expanded,
  group,
  onToggle,
  measureRef,
}: {
  expanded: boolean;
  group: FollowedCompanyEventGroup;
  onToggle(): void;
  measureRef?: RefCallback<HTMLElement>;
}) {
  const moduleLabel = COMPANY_MODULE_LABELS[group.module];
  const attention = group.events.some((event) => event.severity === "attention");
  const regionLabel = `${moduleLabel} ${group.runId} 原子明细`;
  return (
    <article
      className={`followed-company-event-group${attention ? " is-attention" : ""}`}
      ref={measureRef}
    >
      <button
        aria-expanded={expanded}
        aria-label={`${group.companyName} ${moduleLabel} ${group.runId} 变化事件`}
        className="followed-company-event-group-toggle"
        onClick={onToggle}
        type="button"
      >
        <span>
          <strong>{group.companyName}</strong>
          <small>{moduleLabel} · {group.runId}</small>
        </span>
        <span>{group.events.length} 条</span>
        <span>{attention ? "需关注" : "普通"}</span>
      </button>
      {expanded ? (
        <div aria-label={regionLabel} className="followed-company-event-atoms" role="region">
          {group.events.map((event) => (
            <article
              aria-label={`${event.fieldLabel}${CHANGE_LABELS[event.changeKind]}明细`}
              className="followed-company-event-atom"
              key={event.eventId}
            >
              <header>
                <strong>{event.fieldLabel}</strong>
                <span>{CHANGE_LABELS[event.changeKind]}</span>
                <span>{event.severity === "attention" ? "需关注" : "普通"}</span>
                <time dateTime={new Date(event.discoveredAtMs).toISOString()}>
                  {formatTimestamp(event.discoveredAtMs)}
                </time>
              </header>
              <dl>
                <div><dt>变更前</dt><dd><pre>{formatJson(event.before)}</pre></dd></div>
                <div><dt>变更后</dt><dd><pre>{formatJson(event.after)}</pre></dd></div>
              </dl>
            </article>
          ))}
        </div>
      ) : null}
    </article>
  );
});

function formatJson(value: CompanyEventResource["before"]): string {
  if (value === null) return "无";
  if (typeof value === "string") return value || "—";
  return JSON.stringify(sortJson(value), null, 2);
}

function sortJson(value: Exclude<CompanyEventResource["before"], null | string>): unknown {
  if (Array.isArray(value)) return value.map((item) => item === null || typeof item === "string"
    ? item
    : sortJson(item));
  if (typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => {
    const item = value[key];
    return [key, item === null || typeof item === "string" ? item : sortJson(item)];
  }));
}

function formatTimestamp(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(timestamp));
}
