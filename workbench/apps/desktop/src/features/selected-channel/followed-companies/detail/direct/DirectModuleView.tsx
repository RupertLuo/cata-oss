import { hasRetainedModuleData, RetainedModuleNotice } from "../RetainedModuleNotice";
import type {
  CompanyModuleDetailResource,
  CompanyResource,
  StructuredFieldResource,
} from "../../../../../local-backend/selected-channel/followed-companies/contracts";
import { ModuleTable } from "../table/TableModuleView";
import { ExpandableText } from "./ExpandableText";

export function DirectModuleView({
  company,
  detail,
}: {
  company: CompanyResource;
  detail: CompanyModuleDetailResource;
}) {
  const fields = directFields(company, detail);
  const retained = hasRetainedModuleData(detail);
  if (detail.resultKind === null) return <StateCopy>本分类尚未采集。</StateCopy>;
  if (detail.resultKind === "unavailable") return <StateCopy>本分类暂时不可用。</StateCopy>;
  if (detail.resultKind === "failed") return <StateCopy>本分类采集失败。</StateCopy>;
  if (detail.resultKind === "empty" || fields.length === 0) {
    return <StateCopy>本分类暂无数据。</StateCopy>;
  }
  if (detail.module === "actualController") {
    return (
      <>
        {retained ? <RetainedModuleNotice /> : null}
        <ModuleTable label="实际控制人" rows={detail.directRows} />
      </>
    );
  }
  return (
    <>
      {retained ? <RetainedModuleNotice /> : null}
      <dl className="followed-company-field-grid">
        {fields.map((field) => {
          const introduction = isIntroduction(field);
          return (
            <div
              className={introduction ? "is-wide" : undefined}
              key={`${field.key}:${field.label}`}
            >
              <dt>{field.label}</dt>
              <dd>{introduction
                ? <ExpandableText value={field.value} />
                : field.value || "—"}</dd>
            </div>
          );
        })}
      </dl>
    </>
  );
}

function directFields(
  company: CompanyResource,
  detail: CompanyModuleDetailResource,
): StructuredFieldResource[] {
  const source = detail.directRows.flatMap((row) => row.fields);
  if (detail.module !== "overview") return source;
  const metadata: StructuredFieldResource[] = [
    { key: "workbenchStatus", label: "经营状态", value: company.status ?? "状态未知" },
    {
      key: "workbenchCreditCode",
      label: "统一社会信用代码",
      value: company.unifiedSocialCreditCode,
    },
    {
      key: "workbenchUpdatedAt",
      label: "本地数据更新时间",
      value: formatTimestamp(company.updatedAtMs),
    },
  ];
  return [...metadata, ...source];
}

function isIntroduction(field: StructuredFieldResource): boolean {
  return /(?:introduction|description|profile|简介|介绍|概况)/i.test(`${field.key} ${field.label}`);
}

function StateCopy({ children }: { children: string }) {
  return <p className="followed-company-module-state">{children}</p>;
}

function formatTimestamp(timestamp: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(timestamp));
}
