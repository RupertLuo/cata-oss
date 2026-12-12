import { useMemo } from "react";

import type {
  CompanyModule,
  CompanySearchResource,
  CompanyUpdateStatusResource,
  FollowCompaniesRequest,
  QccLoginStatusResource,
} from "../../../local-backend/selected-channel/followed-companies/contracts";
import type { FollowedCompaniesController } from "./controller";
import type { FollowedCompaniesState } from "./state";

export interface FollowedCompaniesActions {
  load(): Promise<unknown> | unknown;
  prepareLogin(): Promise<QccLoginStatusResource>;
  finishLogin(): Promise<QccLoginStatusResource>;
  checkLogin(): Promise<QccLoginStatusResource>;
  search(lines: string[]): Promise<CompanySearchResource>;
  confirm(request: FollowCompaniesRequest): Promise<unknown> | unknown;
  unfollow(creditCode: string): Promise<unknown> | unknown;
  startUpdate(): Promise<unknown> | unknown;
  stopUpdate(): Promise<unknown> | unknown;
  resumeUpdate(runId: string): Promise<CompanyUpdateStatusResource>;
  loadMoreCompanies(): Promise<unknown> | unknown;
  loadMoreEvents(): Promise<unknown> | unknown;
  loadCompany(creditCode: string): Promise<unknown> | unknown;
  loadModuleRows(
    creditCode: string,
    module: CompanyModule,
    append: boolean,
  ): Promise<unknown> | unknown;
}

export interface FollowedCompaniesBinding {
  state: FollowedCompaniesState;
  actions: FollowedCompaniesActions;
}

export function useFollowedCompaniesBinding(
  state: FollowedCompaniesState,
  controller: FollowedCompaniesController,
): FollowedCompaniesBinding {
  const actions = useMemo<FollowedCompaniesActions>(() => ({
    checkLogin: () => controller.checkLogin(),
    confirm: (request) => controller.follow(request),
    finishLogin: () => controller.finishLogin(),
    load: () => controller.load(),
    loadCompany: (creditCode) => controller.loadCompany(creditCode),
    loadModuleRows: (creditCode, module, append) => (
      controller.loadModuleRows(creditCode, module, append)
    ),
    loadMoreCompanies: () => controller.loadCompanies({ followed: true }, true),
    loadMoreEvents: () => controller.loadEvents({}, true),
    prepareLogin: () => controller.prepareLogin(),
    resumeUpdate: (runId) => controller.resumeUpdate(runId),
    search: (lines) => controller.search(lines),
    startUpdate: () => controller.startUpdate(),
    stopUpdate: () => controller.stopUpdate(),
    unfollow: (creditCode) => controller.unfollow(creditCode),
  }), [controller]);
  return useMemo(() => ({ actions, state }), [actions, state]);
}
