import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type {
  CompanyDetailResource,
  CompanyModule,
  ModuleRowResource,
} from "../../../../local-backend/selected-channel/followed-companies/contracts";
import type { AppFailure } from "../../../../local-backend/app-failure";
import type {
  FollowedCompaniesReadStates,
  FollowedCompaniesRequestState,
} from "../../../../state/selected-channel/followed-companies/state";
import { CatalystTabs } from "../../../../ui/components/tabs/CatalystTabs";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";
import { CompanyModuleNav } from "./CompanyModuleNav";
import { DirectModuleView } from "./direct/DirectModuleView";
import { COMPANY_MODULE_LABELS, DIRECT_MODULES, TABLE_MODULES } from "./module-config";
import { TableModuleView } from "./table/TableModuleView";
import { recordFailureHandler } from "../../../../platform/error-diagnostics";

export function FollowedCompanyReader({
  creditCode,
  detail,
  detailRead,
  loadModuleRows,
  moduleNextOffsets,
  moduleReads,
  moduleRows,
  onBack,
  selectedCreditCode,
}: {
  creditCode: string;
  detail: CompanyDetailResource | null;
  detailRead: FollowedCompaniesRequestState;
  loadModuleRows(
    creditCode: string,
    module: CompanyModule,
    append: boolean,
  ): Promise<unknown> | unknown;
  moduleNextOffsets: Partial<Record<CompanyModule, number | null>>;
  moduleReads: FollowedCompaniesReadStates["moduleRows"];
  moduleRows: Partial<Record<CompanyModule, ModuleRowResource[]>>;
  onBack(): void;
  selectedCreditCode: string | null;
}) {
  const [activeModule, setActiveModule] = useState<CompanyModule>("overview");
  const requestedModules = useRef(new Set<CompanyModule>());
  const visibleDetail = selectedCreditCode === creditCode
    && detail?.company.unifiedSocialCreditCode === creditCode
    ? detail
    : null;

  useEffect(() => {
    setActiveModule("overview");
    requestedModules.current.clear();
  }, [creditCode]);

  const requestRows = useCallback((module: CompanyModule, append: boolean) => {
    if (!append) requestedModules.current.add(module);
    void (async () => loadModuleRows(creditCode, module, append))().catch(recordFailureHandler("followed-companies.module.load"));
  }, [creditCode, loadModuleRows]);

  const selectModule = (module: CompanyModule) => {
    setActiveModule(module);
    if (TABLE_MODULES.has(module)
      && moduleRows[module] === undefined
      && moduleReads[module].status !== "loading"
      && !requestedModules.current.has(module)) {
      requestRows(module, false);
    }
  };

  const moduleDetail = visibleDetail?.modules.find((item) => item.module === activeModule) ?? null;
  const label = COMPANY_MODULE_LABELS[activeModule];
  const detailFailure = detailRead.failure;
  const companyFailure = visibleDetail?.latestUpdateErrorCode
    ? visibleDetail.latestUpdateFailure
      ?? historicalFailure(visibleDetail.latestUpdateErrorCode, "企业更新未完成。")
    : null;
  const moduleFailure = moduleDetail?.latestRunErrorCode
    ? moduleDetail.latestRunFailure
      ?? historicalFailure(moduleDetail.latestRunErrorCode, "企业分类更新未完成。")
    : null;
  const visibleFailureKeys = new Set<string>();
  const showDetailFailure = uniqueFailure(detailFailure, visibleFailureKeys);
  const showCompanyFailure = uniqueFailure(companyFailure, visibleFailureKeys);
  const showModuleFailure = uniqueFailure(moduleFailure, visibleFailureKeys);
  return (
    <section aria-label="企业详情" className="followed-company-reader" role="region">
      <div aria-label="企业详情工具栏" className="followed-company-reader-toolbar" role="toolbar">
        <button aria-label="返回企业列表" onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" size={17} />
          返回企业列表
        </button>
        <h2>{visibleDetail?.company.name ?? "企业详情"}</h2>
      </div>
      {visibleDetail ? (
        <>
          {detailRead.status === "loading" ? (
            <p className="followed-company-reader-notice" role="status">
              正在刷新企业详情，当前显示上次数据。
            </p>
          ) : null}
          {showDetailFailure && detailFailure ? (
            <ErrorNotice compact context="企业详情刷新失败，当前显示上次数据" failure={detailFailure} />
          ) : null}
          {showCompanyFailure && companyFailure ? (
            <ErrorNotice
              compact
              context="企业最近一次更新失败"
              failure={companyFailure}
            />
          ) : null}
          <CatalystTabs.Root onValueChange={selectModule} value={activeModule}>
            <CompanyModuleNav />
          <CatalystTabs.Panel
            aria-labelledby={`followed-company-tab-${activeModule}`}
            className="followed-company-module-panel"
            id={`followed-company-panel-${activeModule}`}
            value={activeModule}
          >
            {showModuleFailure && moduleFailure ? (
              <ErrorNotice
                compact
                context={`${label}最近一次更新失败`}
                failure={moduleFailure}
              />
            ) : null}
            {moduleDetail && DIRECT_MODULES.has(activeModule) ? (
              <DirectModuleView company={visibleDetail.company} detail={moduleDetail} />
            ) : null}
            {moduleDetail && TABLE_MODULES.has(activeModule) ? (
              <TableModuleView
                detail={moduleDetail}
                label={label}
                nextOffset={moduleNextOffsets[activeModule]}
                onLoadMore={() => requestRows(activeModule, true)}
                onRetry={() => requestRows(activeModule, false)}
                read={moduleReads[activeModule]}
                rows={moduleRows[activeModule]}
              />
            ) : null}
            {!moduleDetail ? <p className="followed-company-module-state">本分类暂无数据。</p> : null}
          </CatalystTabs.Panel>
          </CatalystTabs.Root>
        </>
      ) : detailRead.failure ? (
        <ErrorNotice compact context="企业详情读取失败，请返回企业列表后重试" failure={detailRead.failure} />
      ) : (
        <p className="followed-company-reader-state" role="status">正在读取企业详情…</p>
      )}
    </section>
  );
}

function historicalFailure(code: string, message: string): AppFailure {
  return {
    status: null,
    code,
    message,
    action: "请检查企业信息服务的登录或访问状态后重试。",
    retryable: null,
    diagnostic: null,
  };
}

function uniqueFailure(failure: AppFailure | null, seen: Set<string>): boolean {
  if (!failure) return false;
  const snapshot = failure as AppFailure & { occurredAtMs?: number | null };
  const diagnostic = failure.diagnostic;
  const identity = JSON.stringify([
    failure.status,
    failure.code,
    failure.message,
    failure.action,
    failure.retryable,
    snapshot.occurredAtMs ?? null,
    diagnostic?.source ?? null,
    diagnostic?.rawCode ?? null,
    diagnostic?.rawMessage ?? null,
    diagnostic?.rawAction ?? null,
  ]);
  if (seen.has(identity)) return false;
  seen.add(identity);
  return true;
}
