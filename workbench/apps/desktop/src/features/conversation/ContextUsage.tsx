import type { ContextUsageResource } from "../../local-backend/contracts";

export function ContextUsage({
  usage,
}: {
  usage?: ContextUsageResource;
}) {
  if (!usage) return null;
  const details = [
    usage.autoCompactScopeLimit !== undefined
      ? `有效上限 ${compactNumber(usage.autoCompactScopeLimit)}`
      : null,
    usage.tokensUntilCompaction !== undefined
      ? `距自动压缩 ${compactNumber(usage.tokensUntilCompaction)}`
      : null,
  ].filter((value): value is string => value !== null).join(" · ");
  return (
    <div
      aria-label="上下文用量"
      className="context-usage"
      data-full-context-window={usage.fullContextWindowLimit}
      title={details || undefined}
    >
      <span>上下文</span>
      <strong>{compactNumber(usage.activeContextTokens)}</strong>
      {usage.fullContextWindowLimit !== undefined ? (
        <span aria-hidden="true">/</span>
      ) : null}
      {usage.fullContextWindowLimit !== undefined ? (
        <span>{compactNumber(usage.fullContextWindowLimit)}</span>
      ) : null}
    </div>
  );
}

function compactNumber(value: number): string {
  const absolute = Math.max(0, value);
  if (absolute >= 1_000_000) return `${trim(absolute / 1_000_000)}M`;
  if (absolute >= 1_000) return `${trim(absolute / 1_000)}K`;
  return String(Math.trunc(absolute));
}

function trim(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}
