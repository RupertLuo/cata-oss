import { createContext, useContext, useId, useRef, useState } from "react";

import {
  formatFailureForCopy,
  historicalFailureLabel,
  isCustomerFacingFailure,
  normalizeAppFailure,
  type AppFailure,
  type SafeDiagnostic,
  customerFacingFailure,
} from "../../../presentation/customer-error";
import "./error-notice.css";

type FailureRecorder = (operation: string, error: unknown) => void;
const discardUnconfiguredTestDiagnostic: FailureRecorder = () => undefined;
const FailureRecorderContext = createContext<FailureRecorder>(discardUnconfiguredTestDiagnostic);

export const ErrorNoticeFailureRecorderProvider = FailureRecorderContext.Provider;

export interface ErrorNoticeProps {
  failure: AppFailure;
  context?: string;
  compact?: boolean;
  onDismiss?: () => void;
}

/** Shows the approved product failure and its already-sanitized diagnostic together. */
export function ErrorNotice(props: ErrorNoticeProps) {
  const onCopyFailure = useContext(FailureRecorderContext);
  return <ErrorNoticeView {...props} onCopyFailure={onCopyFailure} />;
}

function ErrorNoticeView({
  compact = false,
  context,
  failure,
  onDismiss,
  onCopyFailure,
}: ErrorNoticeProps & { onCopyFailure: FailureRecorder }) {
  const [copyResult, setCopyResult] = useState<{
    failure: AppFailure;
    text: string;
    failed: boolean;
  } | null>(null);
  const copyAttempt = useRef(0);
  const [dismissedFailure, setDismissedFailure] = useState<AppFailure | null>(null);
  const [technicalFailure, setTechnicalFailure] = useState<AppFailure | null>(null);
  const copyStatusId = useId();
  const technicalDetailsId = useId();
  const normalizedFailure = normalizeAppFailure(failure);
  const presentedFailure = isCustomerFacingFailure(failure)
    ? normalizedFailure
    : customerFacingFailure(normalizedFailure);
  const historicalLabel = historicalFailureLabel(failure);
  const copyFailure = historicalLabel
    ? {
      ...presentedFailure,
      code: failure.code,
      occurredAtMs: (failure as AppFailure & { occurredAtMs?: unknown }).occurredAtMs,
    }
    : presentedFailure;
  const copyText = formatFailureForCopy(copyFailure, context);
  const diagnostic = formatDiagnosticForDisplay(presentedFailure.diagnostic);
  const technicalDetailsOpen = technicalFailure === failure;
  const currentCopyResult = copyResult?.failure === failure && copyResult.text === copyText
    ? copyResult
    : null;

  if (dismissedFailure === failure) return null;

  const copy = async () => {
    const attempt = ++copyAttempt.current;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(copyText);
      if (attempt === copyAttempt.current) setCopyResult({ failure, text: copyText, failed: false });
    } catch (error) {
      onCopyFailure("error-notice.copy", error);
      if (attempt === copyAttempt.current) setCopyResult({ failure, text: copyText, failed: true });
    }
  };

  return (
    <div className="error-notice-group">
      <section
        className={compact ? "error-notice error-notice--compact" : "error-notice"}
        data-error-code={presentedFailure.code}
        role="alert"
      >
        <button
          aria-label="关闭错误信息"
          className="error-notice__dismiss"
          onClick={() => {
            setDismissedFailure(failure);
            onDismiss?.();
          }}
          title="关闭"
          type="button"
        >
          <span aria-hidden="true">×</span>
        </button>
        {context ? <strong className="error-notice__context">{context}</strong> : null}
        {historicalLabel ? <small>{historicalLabel}</small> : null}
        <p className="error-notice__message">{presentedFailure.message}</p>
        {presentedFailure.action ? <p className="error-notice__action">{presentedFailure.action}</p> : null}
        {diagnostic ? (
          <button
            aria-controls={technicalDetailsId}
            aria-expanded={technicalDetailsOpen}
            className="error-notice__technical"
            onClick={() => setTechnicalFailure(technicalDetailsOpen ? null : failure)}
            type="button"
          >
            {technicalDetailsOpen ? "收起技术信息" : "查看技术信息"}
          </button>
        ) : null}
        <button
          aria-describedby={copyStatusId}
          className="error-notice__copy"
          onClick={() => void copy()}
          type="button"
        >
          复制问题详情
        </button>
      </section>
      {diagnostic ? (
        <div hidden={!technicalDetailsOpen} id={technicalDetailsId}>
          {presentedFailure.diagnostic?.rawCode ? (
            <code aria-hidden="true" className="error-notice__code">{presentedFailure.diagnostic.rawCode}</code>
          ) : null}
          <pre aria-label="原始错误信息" className="error-notice__diagnostic">{diagnostic}</pre>
        </div>
      ) : null}
      {currentCopyResult?.failed ? (
        <pre
          aria-label="可手动复制的问题详情"
          className="error-notice__diagnostic"
          style={{ userSelect: "text" }}
          tabIndex={0}
        >
          {copyText}
        </pre>
      ) : null}
      <span aria-live="polite" className="error-notice__copy-status" id={copyStatusId} role="status">
        {currentCopyResult
          ? currentCopyResult.failed
            ? "自动复制未成功，请选择上方问题详情手动复制。"
            : "问题详情已复制。"
          : ""}
      </span>
    </div>
  );
}

/** Formats only the bounded diagnostic that can be shown beside a product failure. */
export function formatDiagnosticForDisplay(diagnostic: SafeDiagnostic | null): string | null {
  if (!diagnostic) return null;
  return [
    `来源：${diagnostic.source}`,
    ...(diagnostic.rawCode === null ? [] : [`原始代码：${diagnostic.rawCode}`]),
    ...(diagnostic.rawMessage === null ? [] : [`原始说明：${diagnostic.rawMessage}`]),
    ...(diagnostic.rawAction === null ? [] : [`原始建议：${diagnostic.rawAction}`]),
  ].join("\n");
}
