import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Calculator, Loader2, RotateCcw } from "lucide-react";
import { utils } from "xlsx";
import type { CalculationPreviewTicket } from "./calculation-preview-ticket";
import type { CalculationInput } from "./calculation-evidence";
import { loadCalculationEvidence } from "./calculation-sources";
import { resolveEvidencePreview } from "./evidence-source";
import type { CalculationCell } from "./calculation-evaluator";
import type { EvidenceReference } from "./evidence-reference";
import "./CalculationEvidencePreview.css";
import { CalculationInputCells } from "./CalculationInputCells";
import { getEvidenceHost } from "../../platform/evidence-host";

type Loaded = Awaited<ReturnType<typeof loadCalculationEvidence>>;
const symbols: Record<string, string> = {
  add: "+",
  subtract: "−",
  multiply: "×",
  divide: "÷",
  lt: "<",
  lte: "≤",
  gt: ">",
  gte: "≥",
  eq: "=",
  all: "且",
  any: "或",
};
const boolText = (v: string | boolean) =>
  typeof v === "boolean" ? (v ? "成立" : "不成立") : v;
const cellAddress = (cell: CalculationCell) =>
  `${cell.sheet}!${utils.encode_cell({ r: cell.row - 1, c: cell.column - 1 })}`;

export function CalculationEvidencePreview({
  ticket,
  onOpenFilePath,
  active = true,
}: {
  ticket: CalculationPreviewTicket;
  onOpenFilePath?: (path: string) => unknown;
  active?: boolean;
}) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [failure, setFailure] = useState<string>();
  const [openFailure, setOpenFailure] = useState<string>();
  const [opening, setOpening] = useState<string>();
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const cached = useRef<
    | {
        ticket: CalculationPreviewTicket;
        retry: number;
        host: unknown;
        value: Loaded;
      }
    | undefined
  >(undefined);
  const host = getEvidenceHost();
  const calculation = ticket.reference.calculation!;
  useEffect(() => {
    const current = ++generation.current;
    if (!active) return;
    if (
      cached.current?.ticket === ticket &&
      cached.current.retry === retry &&
      cached.current.host === host
    ) {
      setLoaded(cached.current.value);
      return;
    }
    const controller = new AbortController();
    setLoaded(undefined);
    setFailure(undefined);
    setOpenFailure(undefined);
    setOpening(undefined);
    void loadCalculationEvidence(
      ticket.reference,
      ticket.threadId,
      () => generation.current === current,
      controller.signal,
    )
      .then((result) => {
        if (generation.current === current) {
          cached.current = { ticket, retry, host, value: result };
          setLoaded(result);
        }
      })
      .catch((error) => {
        if (generation.current === current)
          setFailure(
            error instanceof Error ? error.message : "无法核对计算来源。",
          );
      });
    return () => {
      generation.current++;
      controller.abort();
    };
  }, [ticket, retry, active, host]);

  async function open(reference: EvidenceReference, key: string) {
    if (!onOpenFilePath || opening) return;
    const current = generation.current;
    setOpening(key);
    setOpenFailure(undefined);
    try {
      const resolved = await resolveEvidencePreview(reference, ticket.threadId);
      if (generation.current !== current) return;
      await onOpenFilePath(resolved.path);
    } catch {
      if (generation.current === current)
        setOpenFailure("原文暂不可用，请重试；计算结果不替代来源快照。");
    } finally {
      if (generation.current === current) setOpening(undefined);
    }
  }
  function openInput(input: CalculationInput, cell?: CalculationCell) {
    const source = {
      ...input.source,
      ...(cell
        ? { table: { sheet: cell.sheet, row: cell.row, column: cell.column } }
        : {}),
    };
    return open(
      {
        version: 1,
        title: input.label,
        source,
        ...(input.kind === "extractedNumber" ? { quote: input.quote } : {}),
      },
      `${input.id}:${cell ? cellAddress(cell) : "source"}`,
    );
  }
  if (!active) return null;
  const evaluation = loaded?.evaluation;
  const consistent =
    evaluation?.matches && evaluation.checks.every((c) => c.matches);
  const names = new Map(calculation.inputs.map((i) => [i.id, i.label]));
  calculation.steps.forEach((step, index) =>
    names.set(step.id, `步骤 ${index + 1} 的结果`),
  );
  const displayedExact = (id: string, value: string) => {
    const input = calculation.inputs.find((i) => i.id === id);
    return input?.kind === "extractedNumber"
      ? input.value
      : value === "true"
        ? "成立"
        : value === "false"
          ? "不成立"
          : value;
  };
  return (
    <section className="calculation-preview" aria-label="计算依据">
      <header className="calculation-preview__header">
        <Calculator size={16} />
        <span>计算依据</span>
        <button
          aria-label="重新核对计算来源"
          onClick={() => setRetry((v) => v + 1)}
        >
          <RotateCcw size={14} />
        </button>
      </header>
      <h2>{ticket.reference.title}</h2>
      {!loaded && !failure ? (
        <p className="calculation-preview__status" role="status">
          <Loader2 size={15} className="animate-spin" /> 正在读取并核对来源快照…
        </p>
      ) : null}
      {failure ? (
        <div className="calculation-preview__failure" role="alert">
          <strong>尚未完成计算核对</strong>
          <p>{failure}</p>
          <button onClick={() => setRetry((v) => v + 1)}>重试</button>
          <button
            disabled={!onOpenFilePath || !!opening}
            onClick={() => {
              const { calculation: _, ...reference } = ticket.reference;
              void open(reference, "fallback");
            }}
          >
            查看引用文件
          </button>
        </div>
      ) : null}
      {evaluation && loaded ? (
        <>
          <div
            className={`calculation-preview__result${consistent ? "" : " is-mismatch"}`}
          >
            <span>按声明范围计算</span>
            <strong>{boolText(evaluation.actual)}</strong>
            <span role="status">
              {consistent
                ? "与回复中的结果一致"
                : evaluation.matches
                  ? "数值一致，但条件声明不一致"
                  : `与回复声明不一致（声明：${boolText(evaluation.expected)}）`}
            </span>
            <small>
              精确值 {evaluation.exact} ·{" "}
              {calculation.result.format === "boolean"
                ? "按未舍入值比较"
                : `展示${calculation.result.format === "integer" ? "为整数" : `保留 ${calculation.result.digits ?? 2} 位小数`}，比较使用未舍入值`}
            </small>
          </div>
          <p className="calculation-preview__scope">
            所选范围和业务口径由回复声明。
            {evaluation.hasExtractedInputs
              ? "文本提取值及政策解释仍需人工核对；原句匹配不代表语义已验证。"
              : "算术一致不代替对范围和口径的人工核对。"}
          </p>
          <h3>原始输入</h3>
          {calculation.inputs.map((input) => (
            <section className="calculation-preview__input" key={input.id}>
              <div className="calculation-preview__input-title">
                <strong>{input.label}</strong>
                <span>
                  {input.kind === "extractedNumber"
                    ? input.value
                    : evaluation.inputs.find((i) => i.id === input.id)?.exact}
                </span>
              </div>
              <div
                className="calculation-preview__source"
                title={`${input.source.path}\nSHA-256 ${input.source.digest}`}
              >
                {input.source.path}
                {loaded.snapshots[input.id]?.hasNewerVersion
                  ? " · 使用引用时的旧快照"
                  : " · 快照已核对"}
              </div>
              {input.kind === "extractedNumber" ? (
                <>
                  <p>
                    模型提取值 <strong>{input.value}</strong> · 原句已匹配
                  </p>
                  <blockquote>{input.quote}</blockquote>
                  <button
                    className="calculation-preview__original"
                    disabled={!onOpenFilePath || !!opening}
                    onClick={() => void openInput(input)}
                  >
                    核对原文
                    {input.source.page ? ` · 第 ${input.source.page} 页` : ""}
                    <ArrowUpRight size={13} />
                  </button>
                </>
              ) : (
                <>
                  <p className="calculation-preview__range">
                    {input.reduce === "sum"
                      ? "求和"
                      : input.reduce === "countNonEmpty"
                        ? "非空计数"
                        : `精确计数（等于“${input.equals}”）`}{" "}
                    ·{" "}
                    {input.ranges
                      .map(
                        (r) =>
                          `${r.sheet ? `${r.sheet}!` : ""}${utils.encode_cell({ r: r.startRow - 1, c: r.startColumn - 1 })}:${utils.encode_cell({ r: r.endRow - 1, c: r.endColumn - 1 })}`,
                      )
                      .join("、")}
                  </p>
                  <CalculationInputCells
                    cells={loaded.cells[input.id]}
                    disabled={!onOpenFilePath || !!opening}
                    onOpen={(cell) => void openInput(input, cell)}
                  />
                </>
              )}
            </section>
          ))}
          <h3>计算步骤</h3>
          <ol className="calculation-preview__steps">
            {evaluation.steps.map((step) => (
              <li key={step.id}>
                <span>
                  {step.args
                    .map((arg) => names.get(arg.id) ?? arg.id)
                    .join(` ${symbols[step.op]} `)}
                </span>
                <code>
                  {step.args
                    .map((arg) => displayedExact(arg.id, arg.exact))
                    .join(` ${symbols[step.op]} `)}{" "}
                  = {displayedExact(step.id, step.exact)}
                </code>
              </li>
            ))}
          </ol>
          {calculation.formula ? (
            <details className="calculation-preview__explanation">
              <summary>回复提供的计算说明</summary>
              <code>{calculation.formula}</code>
              <small>说明仅展示；以上结构化步骤决定实际计算。</small>
            </details>
          ) : null}
          {evaluation.checks.length ? (
            <>
              <h3>条件核对</h3>
              {evaluation.checks.map((check, index) => (
                <p
                  className={
                    check.matches
                      ? "calculation-preview__check"
                      : "calculation-preview__check is-mismatch"
                  }
                  key={`${check.ref}:${index}`}
                >
                  {check.label}：<strong>{boolText(check.actual)}</strong>
                  {!check.matches
                    ? `（声明：${boolText(check.expected)}，不一致）`
                    : ""}
                </p>
              ))}
            </>
          ) : null}
        </>
      ) : null}
      {openFailure ? (
        <p role="alert" className="calculation-preview__failure">
          {openFailure}
        </p>
      ) : null}
    </section>
  );
}
