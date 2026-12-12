import {
  Check,
  ChevronLeft,
  ChevronRight,
  FilePenLine,
  Terminal,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import type {
  ElicitationField,
  InteractionResponse,
  PendingInteraction,
  UserInputQuestion,
} from "../../local-backend/contracts";
import { CatalystCheckbox } from "../../ui/components/form/CatalystCheckbox";
import { CatalystField } from "../../ui/components/form/CatalystField";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { CatalystRadioGroup } from "../../ui/components/form/CatalystRadioGroup";
import { CatalystSelect } from "../../ui/components/select/CatalystSelect";
import { useUserInputDraftRegistry } from "./user-input-drafts";

export function InteractionCard({
  interaction,
  onRespond,
}: {
  interaction: PendingInteraction;
  onRespond: (response: InteractionResponse) => Promise<void>;
}) {
  const draftRegistry = useUserInputDraftRegistry();
  const [busy, setBusy] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [expired, setExpired] = useState(
    () => Date.now() >= interaction.expiresAtMs,
  );
  const [failed, setFailed] = useState(false);
  const [answerSummary, setAnswerSummary] = useState<
    Array<{ header: string; value: string }>
  >([]);
  const locked = useRef(false);
  const generation = useRef(0);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    generation.current += 1;
    locked.current = false;
    setBusy(false);
    setCompleted(false);
    setFailed(false);
    setAnswerSummary([]);
    const remaining = interaction.expiresAtMs - Date.now();
    if (remaining <= 0) {
      setExpired(true);
      return;
    }
    setExpired(false);
    const timer = window.setTimeout(() => {
      locked.current = true;
      draftRegistry?.discard(interaction);
      setExpired(true);
    }, remaining);
    return () => {
      window.clearTimeout(timer);
      generation.current += 1;
    };
  }, [interaction.expiresAtMs, interaction.id, draftRegistry]);

  useEffect(() => {
    root.current
      ?.querySelector<HTMLElement>(
        "[data-catalyst-radio]:not([data-disabled]), [data-catalyst-checkbox]:not([data-disabled]), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), a[href]",
      )
      ?.focus();
  }, [interaction.id]);

  const respond = async (response: InteractionResponse) => {
    if (locked.current || expired || Date.now() >= interaction.expiresAtMs)
      return;
    const submittedGeneration = generation.current;
    locked.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await onRespond(response);
      if (
        submittedGeneration !== generation.current ||
        Date.now() >= interaction.expiresAtMs
      )
        return;
      draftRegistry?.discard(interaction);
      if (response.type === "userInput") {
        setAnswerSummary(
          (interaction.questions ?? []).flatMap((question) => {
            const values = response.answers[question.id];
            return values?.length
              ? [
                  {
                    header: question.header,
                    value: question.isSecret ? "已提供" : values.join("、"),
                  },
                ]
              : [];
          }),
        );
      }
      setCompleted(true);
    } catch {
      if (
        submittedGeneration !== generation.current ||
        Date.now() >= interaction.expiresAtMs
      )
        return;
      locked.current = false;
      setFailed(true);
    } finally {
      if (submittedGeneration === generation.current) setBusy(false);
    }
  };

  const cancel = () => {
    switch (interaction.kind) {
      case "commandApproval":
      case "fileApproval":
        return respond({ type: "approval", decision: "cancel" });
      case "userInput":
        return respond({ type: "userInput", answers: {} });
      case "permissionApproval":
        return respond({ type: "permission", decision: "cancel" });
      case "mcpElicitation":
        return respond({ type: "elicitation", action: "cancel" });
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || busy || completed || expired) return;
    event.preventDefault();
    void cancel();
  };
  const disabled = busy || completed || expired;

  return (
    <div className="interaction-card-shell" onKeyDown={onKeyDown} ref={root}>
      {completed ? (
        answerSummary.length ? (
          <section className="user-input-summary" aria-label="已提交的回答">
            <p className="interaction-status" role="status">
              <Check size={15} aria-hidden="true" />
              回答已提交
            </p>
            <dl>
              {answerSummary.map((answer, index) => (
                <div key={index}>
                  <dt>{answer.header}</dt>
                  <dd>{answer.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : (
          <p className="interaction-status" role="status">
            请求已处理
          </p>
        )
      ) : expired ? (
        <p className="interaction-status" role="status">
          请求已过期
        </p>
      ) : interaction.kind === "userInput" ? (
        <UserInputInteraction
          key={`${draftRegistry?.scopeKey ?? ""}:${interaction.id}:${interaction.expiresAtMs}`}
          busy={busy}
          disabled={disabled}
          interaction={interaction}
          onCancel={cancel}
          onSubmit={respond}
        />
      ) : interaction.kind === "permissionApproval" ? (
        <PermissionInteraction
          disabled={disabled}
          interaction={interaction}
          onRespond={respond}
        />
      ) : interaction.kind === "mcpElicitation" ? (
        <ElicitationInteraction
          disabled={disabled}
          interaction={interaction}
          onRespond={respond}
        />
      ) : (
        <ApprovalInteraction
          disabled={disabled}
          interaction={interaction}
          onRespond={respond}
        />
      )}
      {failed && !completed && !expired ? (
        <p className="interaction-submit-error" role="alert">
          {interaction.kind === "userInput"
            ? "提交失败，回答已保留，请重试。"
            : "提交失败，请重试。"}
        </p>
      ) : null}
    </div>
  );
}

function ApprovalInteraction({
  disabled,
  interaction,
  onRespond,
}: {
  disabled: boolean;
  interaction: PendingInteraction;
  onRespond: (response: InteractionResponse) => Promise<void>;
}) {
  const choices = interaction.approvalChoices ?? [
    { id: "decline" as const, label: "Decline" },
    { id: "acceptForSession" as const, label: "Allow for session" },
    { id: "accept" as const, label: "Allow once" },
  ];
  const labels = {
    accept: "允许一次",
    acceptForSession: "本会话允许",
    acceptWithExecpolicyAmendment: "始终允许此命令",
    applyNetworkPolicyAmendment: "应用网络策略",
    decline: "拒绝",
    cancel: "取消并停止",
  } as const;
  const isCommand = interaction.kind === "commandApproval";
  return (
    <section className="approval-interaction" aria-label="需要审批">
      <span aria-hidden="true" className="approval-icon">
        {isCommand ? <Terminal size={16} /> : <FilePenLine size={16} />}
      </span>
      <div className="approval-copy">
        <strong>{isCommand ? "允许运行此命令？" : "允许修改这些文件？"}</strong>
        <p className="approval-summary">{approvalSummary(interaction)}</p>
      </div>
      <div className="interaction-actions approval-actions">
        {choices.map((choice) => (
          <button
            className={
              choice.id === "accept"
                ? "primary-button compact"
                : "secondary-button"
            }
            disabled={disabled}
            key={choice.id}
            onClick={() =>
              void onRespond({ type: "approval", decision: choice.id })
            }
            type="button"
          >
            {labels[choice.id]}
          </button>
        ))}
      </div>
      <details className="approval-details">
        <summary>{isCommand ? "查看命令详情" : "查看修改详情"}</summary>
        <div className="approval-detail">
          <p className="approval-technical-copy">
            {interaction.command ??
              interaction.reason ??
              "Cata 请求继续执行。"}
          </p>
          {interaction.cwd ? (
            <p>
              工作目录 <code>{interaction.cwd}</code>
            </p>
          ) : null}
          {interaction.grantRoot ? (
            <p>
              授权目录 <code>{interaction.grantRoot}</code>
            </p>
          ) : null}
          {interaction.requestedNetwork ||
          interaction.readPaths?.length ||
          interaction.writePaths?.length ? (
            <ul>
              {interaction.requestedNetwork ? <li>网络访问</li> : null}
              {(interaction.readPaths ?? []).map((path) => (
                <li key={`approval-read-${path}`}>
                  读取 <code>{path}</code>
                </li>
              ))}
              {(interaction.writePaths ?? []).map((path) => (
                <li key={`approval-write-${path}`}>
                  写入 <code>{path}</code>
                </li>
              ))}
            </ul>
          ) : null}
          {choices.some((choice) => choice.persistenceScope) ? (
            <ul className="interaction-persistence-effects">
              {choices.map((choice) =>
                choice.persistenceMatch?.type === "execPolicy" ? (
                  <li key={`${choice.id}-persistence`}>
                    匹配命令：{choice.persistenceMatch.pattern.join(" ")}
                  </li>
                ) : choice.persistenceMatch?.type === "networkPolicy" ? (
                  <li key={`${choice.id}-persistence`}>
                    网络规则：
                    {choice.persistenceMatch.action === "allow"
                      ? "允许"
                      : "拒绝"}{" "}
                    {choice.persistenceMatch.host}
                  </li>
                ) : choice.persistenceScope === "execPolicy" ? (
                  <li key={`${choice.id}-persistence`}>
                    将持久化修改执行策略。
                  </li>
                ) : choice.persistenceScope === "networkPolicy" ? (
                  <li key={`${choice.id}-persistence`}>
                    将持久化修改网络策略。
                  </li>
                ) : null,
              )}
            </ul>
          ) : null}
        </div>
      </details>
    </section>
  );
}

function approvalSummary(interaction: PendingInteraction): string {
  const source =
    interaction.command ?? interaction.reason ?? "Cata 请求继续执行。";
  const singleLine = source.replace(/\s+/g, " ").trim();
  return singleLine.length > 110 ? `${singleLine.slice(0, 107)}…` : singleLine;
}

function UserInputInteraction({
  busy,
  disabled,
  interaction,
  onCancel,
  onSubmit,
}: {
  busy: boolean;
  disabled: boolean;
  interaction: PendingInteraction;
  onCancel: () => Promise<void>;
  onSubmit: (response: InteractionResponse) => Promise<void>;
}) {
  const draftRegistry = useUserInputDraftRegistry();
  const [initialDraft] = useState(() => draftRegistry?.read(interaction));
  const [answers, setAnswers] = useState<Record<string, string>>(
    initialDraft?.answers ?? {},
  );
  const [other, setOther] = useState<Record<string, string>>(
    initialDraft?.other ?? {},
  );
  const [questionIndex, setQuestionIndex] = useState(
    initialDraft?.questionIndex ?? 0,
  );
  const questionRoot = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const questions = interaction.questions ?? [];
  const question = questions[questionIndex];
  const isLastQuestion = questionIndex === questions.length - 1;
  const valueFor = (question: UserInputQuestion) => {
    const selected = answers[question.id] ?? "";
    return selected === "__other__" ? (other[question.id] ?? "") : selected;
  };
  const missing = questions.filter(
    (question) => !valueFor(question).trim(),
  ).length;

  useEffect(() => {
    draftRegistry?.write(interaction, { answers, other, questionIndex });
  }, [answers, other, questionIndex, interaction, draftRegistry]);

  useEffect(() => {
    questionRoot.current
      ?.querySelector<HTMLElement>("[data-catalyst-radio], input")
      ?.focus();
  }, [questionIndex]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (disabled || !question || !valueFor(question).trim()) return;
    if (!isLastQuestion) {
      setQuestionIndex((index) => index + 1);
      return;
    }
    if (disabled || missing || !questions.length) return;
    const response: Record<string, string[]> = {};
    for (const question of questions) {
      response[question.id] = [valueFor(question)];
    }
    void onSubmit({ type: "userInput", answers: response });
  };

  return (
    <form
      className="interaction-card user-input-card"
      onSubmit={submit}
      aria-label="需要你回答"
      aria-busy={busy}
    >
      <div className="user-input-heading">
        <strong>{question?.question ?? "问题不可用"}</strong>
        {questions.length > 1 ? (
          <nav className="user-input-pagination" aria-label="问题导航">
            <button
              type="button"
              aria-label="上一题"
              disabled={disabled || questionIndex === 0}
              onClick={() => setQuestionIndex((index) => index - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            <span aria-live="polite">
              {questionIndex + 1} / {questions.length}
            </span>
            <button
              type="button"
              aria-label="下一题"
              disabled={
                disabled ||
                isLastQuestion ||
                !question ||
                !valueFor(question).trim()
              }
              onClick={() => setQuestionIndex((index) => index + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </nav>
        ) : null}
      </div>
      <div
        ref={questionRoot}
        onKeyDown={(event) => {
          if (
            disabled ||
            event.isDefaultPrevented() ||
            event.nativeEvent.isComposing ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            !question
          )
            return;
          if (
            (event.target as HTMLElement).closest(
              "input, textarea, [contenteditable=true]",
            )
          )
            return;
          const index = /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : -1;
          const option = question.options?.[index];
          if (option) {
            event.preventDefault();
            setAnswers((current) => ({
              ...current,
              [question.id]: option.label,
            }));
          } else if (
            question.isOther &&
            index >= 0 &&
            index === question.options?.length
          ) {
            event.preventDefault();
            setAnswers((current) => ({
              ...current,
              [question.id]: "__other__",
            }));
          }
        }}
      >
        {question ? (
          <UserInputQuestionControl
            answer={answers[question.id] ?? ""}
            disabled={disabled}
            key={question.id}
            onAnswer={(answer) =>
              setAnswers((current) => ({ ...current, [question.id]: answer }))
            }
            onOther={(answer) =>
              setOther((current) => ({ ...current, [question.id]: answer }))
            }
            other={other[question.id] ?? ""}
            question={question}
          />
        ) : null}
      </div>
      <div className="user-input-footer">
        <p className="user-input-hint" id={hintId} aria-live="polite">
          {busy
            ? "正在提交回答…"
            : missing
              ? `还有 ${missing} 个问题待回答`
              : questions.length
                ? "回答后继续当前任务"
                : "问题不可用，可取消后重试"}
        </p>
        <div className="interaction-actions">
          <button
            className="secondary-button"
            disabled={disabled}
            onClick={() => void onCancel()}
            type="button"
          >
            取消
          </button>
          <button
            className="primary-button compact"
            disabled={
              disabled ||
              !question ||
              !valueFor(question).trim() ||
              (isLastQuestion && missing > 0)
            }
            aria-describedby={hintId}
            type="submit"
          >
            {busy ? "正在提交…" : isLastQuestion ? "提交回答" : "继续"}
          </button>
        </div>
      </div>
    </form>
  );
}

function UserInputQuestionControl({
  answer,
  disabled,
  onAnswer,
  onOther,
  other,
  question,
}: {
  answer: string;
  disabled: boolean;
  onAnswer: (answer: string) => void;
  onOther: (answer: string) => void;
  other: string;
  question: UserInputQuestion;
}) {
  if (question.options?.length) {
    return (
      <fieldset className="interaction-fieldset" aria-label={question.header}>
        <CatalystRadioGroup.Root
          className="interaction-choice-group"
          disabled={disabled}
          name={question.id}
          onValueChange={onAnswer}
          value={answer}
        >
          {question.options.map((option, index) => (
            <label className="interaction-choice" key={option.label}>
              <CatalystRadioGroup.Radio
                className="user-input-choice-marker"
                value={option.label}
              >
                <span aria-hidden="true">{index + 1}</span>
              </CatalystRadioGroup.Radio>
              <span className="user-input-choice-copy">
                <span>{option.label}</span>
                <small>{option.description}</small>
              </span>
            </label>
          ))}
          {question.isOther ? (
            <>
              <label className="interaction-choice">
                <CatalystRadioGroup.Radio
                  className="user-input-choice-marker"
                  value="__other__"
                >
                  <span aria-hidden="true">{question.options.length + 1}</span>
                </CatalystRadioGroup.Radio>
                <span>其他</span>
              </label>
              {answer === "__other__" ? (
                <CatalystInput
                  aria-label="其他回答"
                  autoFocus
                  disabled={disabled}
                  onValueChange={onOther}
                  type={question.isSecret ? "password" : "text"}
                  value={other}
                />
              ) : null}
            </>
          ) : null}
        </CatalystRadioGroup.Root>
      </fieldset>
    );
  }

  return (
    <CatalystField.Root className="field" render={<label />}>
      <CatalystInput
        aria-label={question.header}
        disabled={disabled}
        id={`question-${question.id}`}
        onValueChange={onAnswer}
        type={question.isSecret ? "password" : "text"}
        value={answer}
      />
    </CatalystField.Root>
  );
}

function PermissionInteraction({
  disabled,
  interaction,
  onRespond,
}: {
  disabled: boolean;
  interaction: PendingInteraction;
  onRespond: (response: InteractionResponse) => Promise<void>;
}) {
  return (
    <section className="interaction-card permission-card" aria-label="权限请求">
      <div>
        <strong>请求额外权限</strong>
        {interaction.reason ? <p>{interaction.reason}</p> : null}
        {interaction.cwd ? <code>{interaction.cwd}</code> : null}
        <ul>
          {interaction.requestedNetwork ? <li>网络访问</li> : null}
          {(interaction.readPaths ?? []).map((path) => (
            <li key={`read-${path}`}>
              读取 <code>{path}</code>
            </li>
          ))}
          {(interaction.writePaths ?? []).map((path) => (
            <li key={`write-${path}`}>
              写入 <code>{path}</code>
            </li>
          ))}
        </ul>
      </div>
      <div className="interaction-actions">
        <button
          className="secondary-button"
          disabled={disabled}
          onClick={() =>
            void onRespond({ type: "permission", decision: "cancel" })
          }
          type="button"
        >
          取消
        </button>
        <button
          className="secondary-button"
          disabled={disabled}
          onClick={() =>
            void onRespond({ type: "permission", decision: "decline" })
          }
          type="button"
        >
          拒绝
        </button>
        <button
          className="secondary-button"
          disabled={disabled}
          onClick={() =>
            void onRespond({
              type: "permission",
              decision: "grant",
              scope: "turn",
            })
          }
          type="button"
        >
          本轮允许
        </button>
        <button
          className="primary-button compact"
          disabled={disabled}
          onClick={() =>
            void onRespond({
              type: "permission",
              decision: "grant",
              scope: "session",
            })
          }
          type="button"
        >
          本会话允许
        </button>
      </div>
    </section>
  );
}

function ElicitationInteraction({
  disabled,
  interaction,
  onRespond,
}: {
  disabled: boolean;
  interaction: PendingInteraction;
  onRespond: (response: InteractionResponse) => Promise<void>;
}) {
  const [content, setContent] = useState<Record<string, unknown>>({});

  useEffect(() => {
    setContent(
      Object.fromEntries(
        (interaction.elicitationFields ?? [])
          .filter((field) => field.defaultValue !== undefined)
          .map((field) => [
            field.id,
            Array.isArray(field.defaultValue)
              ? [...field.defaultValue]
              : field.defaultValue,
          ]),
      ),
    );
  }, [interaction.id]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (interaction.elicitationRenderable === false) return;
    const typedContent: Record<string, unknown> = {};
    for (const field of interaction.elicitationFields ?? []) {
      const value = content[field.id];
      if (field.required && (value === undefined || value === "")) {
        return;
      }
      if (
        field.kind === "multiSelect" &&
        Array.isArray(value) &&
        ((field.minItems !== undefined && value.length < field.minItems) ||
          (field.maxItems !== undefined && value.length > field.maxItems))
      ) {
        return;
      }
      if (value === undefined) continue;
      if (field.kind === "number" || field.kind === "integer") {
        const numeric =
          typeof value === "number"
            ? value
            : typeof value === "string" && value.trim() !== ""
              ? Number(value)
              : Number.NaN;
        if (!Number.isFinite(numeric)) {
          return;
        }
        typedContent[field.id] = numeric;
      } else {
        typedContent[field.id] = value;
      }
    }
    void onRespond({
      type: "elicitation",
      action: "accept",
      content: typedContent,
    });
  };

  const safeUrl =
    interaction.elicitationMode === "url" &&
    interaction.url &&
    /^https?:\/\//i.test(interaction.url)
      ? interaction.url
      : undefined;

  return (
    <form className="interaction-card elicitation-card" onSubmit={submit}>
      <div>
        <strong>{interaction.serverName ?? "MCP"} 请求输入</strong>
        {interaction.message ? <p>{interaction.message}</p> : null}
        {safeUrl ? (
          <a href={safeUrl} rel="noreferrer" target="_blank">
            打开请求页面
          </a>
        ) : null}
        {interaction.elicitationRenderable === false ? (
          <p role="status">无法安全显示此表单，请拒绝或取消。</p>
        ) : null}
      </div>
      {(interaction.elicitationFields ?? []).map((field) => (
        <ElicitationFieldControl
          disabled={disabled}
          field={field}
          key={field.id}
          onChange={(value) =>
            setContent((current) => ({ ...current, [field.id]: value }))
          }
          value={content[field.id]}
        />
      ))}
      <div className="interaction-actions">
        <button
          className="secondary-button"
          disabled={disabled}
          onClick={() =>
            void onRespond({ type: "elicitation", action: "cancel" })
          }
          type="button"
        >
          取消
        </button>
        <button
          className="secondary-button"
          disabled={disabled}
          onClick={() =>
            void onRespond({ type: "elicitation", action: "decline" })
          }
          type="button"
        >
          拒绝
        </button>
        {interaction.elicitationRenderable !== false ? (
          <button
            className="primary-button compact"
            disabled={disabled}
            type="submit"
          >
            提交
          </button>
        ) : null}
      </div>
    </form>
  );
}

function ElicitationFieldControl({
  disabled,
  field,
  onChange,
  value,
}: {
  disabled: boolean;
  field: ElicitationField;
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  const id = `elicitation-${field.id}`;
  if (field.kind === "boolean") {
    return (
      <label className="interaction-choice">
        <CatalystCheckbox.Root
          checked={value === true}
          disabled={disabled}
          onCheckedChange={onChange}
        >
          <CatalystCheckbox.Indicator />
        </CatalystCheckbox.Root>
        <span>{field.title}</span>
      </label>
    );
  }
  if (field.kind === "select") {
    return (
      <label className="field">
        <span>{field.title}</span>
        <CatalystSelect
          ariaLabel={field.title}
          disabled={disabled}
          onValueChange={onChange}
          options={[{ value: "", label: "请选择" }, ...field.options]}
          value={typeof value === "string" ? value : ""}
        />
      </label>
    );
  }
  if (field.kind === "multiSelect") {
    const selected = Array.isArray(value) ? value : [];
    return (
      <fieldset className="interaction-fieldset">
        <legend>{field.title}</legend>
        {field.minItems !== undefined || field.maxItems !== undefined ? (
          <small>
            请选择
            {field.minItems !== undefined ? `至少 ${field.minItems}` : ""}
            {field.minItems !== undefined && field.maxItems !== undefined
              ? "、"
              : ""}
            {field.maxItems !== undefined ? `至多 ${field.maxItems}` : ""} 项
          </small>
        ) : null}
        {field.options.map((option) => (
          <label className="interaction-choice" key={option.value}>
            <CatalystCheckbox.Root
              aria-label={option.label}
              checked={selected.includes(option.value)}
              disabled={
                disabled ||
                (field.maxItems !== undefined &&
                  selected.length >= field.maxItems &&
                  !selected.includes(option.value))
              }
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? [...selected, option.value]
                    : selected.filter((item) => item !== option.value),
                )
              }
            >
              <CatalystCheckbox.Indicator />
            </CatalystCheckbox.Root>
            <span aria-hidden="true">{option.label}</span>
          </label>
        ))}
      </fieldset>
    );
  }
  return (
    <CatalystField.Root className="field" render={<label />}>
      <span>{field.title}</span>
      {field.description ? <small>{field.description}</small> : null}
      <CatalystInput
        aria-label={field.title}
        disabled={disabled}
        id={id}
        onValueChange={onChange}
        max={field.maximum}
        maxLength={field.maxLength}
        min={field.minimum}
        minLength={field.minLength}
        required={field.required}
        step={
          field.kind === "integer" || field.kind === "number"
            ? "any"
            : undefined
        }
        type={
          field.kind !== "text"
            ? "number"
            : field.format === "email"
              ? "email"
              : field.format === "uri"
                ? "url"
                : field.format === "date"
                  ? "date"
                  : "text"
        }
        value={
          typeof value === "string" || typeof value === "number" ? value : ""
        }
      />
    </CatalystField.Root>
  );
}
