import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { utils } from "xlsx";
import type { CalculationCell } from "./calculation-evaluator";

export function CalculationInputCells({
  cells,
  disabled,
  onOpen,
}: {
  cells: CalculationCell[];
  disabled: boolean;
  onOpen(cell: CalculationCell): void;
}) {
  const [expanded, setExpanded] = useState(cells.length <= 12);
  const [page, setPage] = useState(0);
  const pages = Math.ceil(cells.length / 100);
  const visible = expanded ? cells.slice(page * 100, (page + 1) * 100) : [];
  return (
    <details
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>{cells.length} 个原始单元格 · 点击坐标查看原文</summary>
      {expanded ? (
        <>
          <div className="calculation-preview__cells">
            <table>
              <thead>
                <tr>
                  <th>原始坐标</th>
                  <th>原始值</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((cell) => (
                  <tr key={`${cell.sheet}:${cell.row}:${cell.column}`}>
                    <td>
                      <button disabled={disabled} onClick={() => onOpen(cell)}>
                        {cell.sheet}!
                        {utils.encode_cell({
                          r: cell.row - 1,
                          c: cell.column - 1,
                        })}
                        <ArrowUpRight size={12} />
                      </button>
                    </td>
                    <td>
                      <span title={cell.raw ?? "空白"}>
                        {cell.raw ?? "（空白）"}
                      </span>
                      {cell.formula || cell.formulaKind ? (
                        <small title={cell.formula}>
                          {cell.formulaKind
                            ? `${cell.formulaKind === "array" ? "数组" : "共享"}公式缓存 · ${cell.formulaSource ? `${cell.formulaSource} 原式` : "未展开公式"}`
                            : "公式缓存值"}{" "}
                          · {cell.formula}
                        </small>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 ? (
            <nav
              className="calculation-preview__pagination"
              aria-label="原始单元格分页"
            >
              <button
                disabled={page === 0}
                onClick={() => setPage((n) => n - 1)}
              >
                上一页
              </button>
              <span>
                {page * 100 + 1}–{Math.min((page + 1) * 100, cells.length)} /{" "}
                {cells.length} 个 · 第 {page + 1}/{pages} 页
              </span>
              <button
                disabled={page === pages - 1}
                onClick={() => setPage((n) => n + 1)}
              >
                下一页
              </button>
            </nav>
          ) : null}
        </>
      ) : null}
    </details>
  );
}
