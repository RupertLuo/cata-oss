import { hasRetainedModuleData, RetainedModuleNotice } from "../RetainedModuleNotice";
import type {
  CompanyModuleDetailResource,
  ModuleRowResource,
} from "../../../../../local-backend/selected-channel/followed-companies/contracts";
import type { FollowedCompaniesRequestState } from "../../../../../state/selected-channel/followed-companies/state";
import { ErrorNotice } from "../../../../../ui/patterns/error-notice/ErrorNotice";

export function TableModuleView({
  detail,
  label,
  nextOffset,
  onLoadMore,
  onRetry,
  read,
  rows,
}: {
  detail: CompanyModuleDetailResource;
  label: string;
  nextOffset: number | null | undefined;
  onLoadMore(): void;
  onRetry(): void;
  read: FollowedCompaniesRequestState;
  rows: ModuleRowResource[] | undefined;
}) {
  const hasRows = (rows?.length ?? 0) > 0;
  const retained = hasRetainedModuleData(detail);
  return (
    <>
      {retained && hasRows ? (
        <RetainedModuleNotice />
      ) : null}
      {read.failure ? (
        <ErrorNotice
          compact
          context={hasRows ? "分类数据读取失败，当前显示已加载数据" : "分类数据读取失败"}
          failure={read.failure}
        />
      ) : null}
      {hasRows ? <ModuleTable label={label} rows={rows ?? []} /> : (
        <TableState detail={detail} read={read} rows={rows} />
      )}
      {read.status === "error" && !hasRows ? (
        <button className="secondary-button" onClick={onRetry} type="button">重试{label}</button>
      ) : null}
      {nextOffset !== null && nextOffset !== undefined ? (
        <button
          className="secondary-button followed-company-table-more"
          disabled={read.status === "loading"}
          onClick={onLoadMore}
          type="button"
        >加载更多{label}</button>
      ) : null}
    </>
  );
}

function TableState({
  detail,
  read,
  rows,
}: {
  detail: CompanyModuleDetailResource;
  read: FollowedCompaniesRequestState;
  rows: ModuleRowResource[] | undefined;
}) {
  if (read.status === "loading" || (rows === undefined && read.status !== "error")) {
    return <p className="followed-company-module-state" role="status">正在读取分类数据…</p>;
  }
  if (read.status === "error") return null;
  if (detail.resultKind === null) return <p className="followed-company-module-state">本分类尚未采集。</p>;
  if (detail.resultKind === "unavailable") {
    return <p className="followed-company-module-state">本分类暂时不可用。</p>;
  }
  if (detail.resultKind === "failed") {
    return <p className="followed-company-module-state">本分类采集失败。</p>;
  }
  return <p className="followed-company-module-state">本分类暂无数据。</p>;
}

export function ModuleTable({ label, rows }: { label: string; rows: ModuleRowResource[] }) {
  const columns = collectColumns(rows);
  if (columns.length === 0) return <p className="followed-company-module-state">本分类暂无数据。</p>;
  return (
    <div className="followed-company-table-scroll">
      <table aria-label={`${label}数据`} className="followed-company-table">
        <thead><tr>{columns.map((column) => (
          <th key={column.key} scope="col">{column.label}</th>
        ))}</tr></thead>
        <tbody>{rows.map((row) => {
          const values = new Map(row.fields.map((field) => [field.key, field.value]));
          return (
            <tr key={row.rowId}>{columns.map((column) => (
              <td key={`${row.rowId}:${column.key}`}>{values.get(column.key) || "—"}</td>
            ))}</tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

function collectColumns(rows: ModuleRowResource[]): Array<{ key: string; label: string }> {
  const columns = new Map<string, string>();
  for (const row of rows) {
    for (const field of row.fields) {
      if (!columns.has(field.key)) columns.set(field.key, field.label);
    }
  }
  return [...columns].map(([key, label]) => ({ key, label }));
}
