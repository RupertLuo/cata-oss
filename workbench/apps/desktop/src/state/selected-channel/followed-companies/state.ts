import type { EventEnvelope } from "../../../local-backend/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import {
  COMPANY_MODULES,
  decodeCompanyUpdateStatusResource,
  type CompanyDetailResource,
  type CompanyEventGroupResource,
  type CompanyModule,
  type CompanyResource,
  type CompanyUpdateStatusResource,
  type FollowedCompaniesOverviewResource,
  type ModuleRowResource,
  type QccLoginStatusKind,
} from "../../../local-backend/selected-channel/followed-companies/contracts";

export type FollowedCompaniesMutationLane = "search" | "follow" | "membership" | "update";

export interface FollowedCompaniesRequestState {
  status: "idle" | "loading" | "ready" | "error";
  failure: AppFailure | null;
}

export interface FollowedCompaniesMutationState {
  active: string | null;
  failure: AppFailure | null;
}

export interface FollowedCompaniesReadStates {
  overview: FollowedCompaniesRequestState;
  companies: FollowedCompaniesRequestState;
  events: FollowedCompaniesRequestState;
  detail: FollowedCompaniesRequestState;
  login: FollowedCompaniesRequestState;
  updateStatus: FollowedCompaniesRequestState;
  moduleRows: Record<CompanyModule, FollowedCompaniesRequestState>;
}

export interface FollowedCompaniesState {
  overview: FollowedCompaniesOverviewResource | null;
  companies: CompanyResource[];
  companyNextOffset: number | null;
  companiesCapped: boolean;
  events: CompanyEventGroupResource[];
  eventNextOffset: number | null;
  eventsCapped: boolean;
  selectedCreditCode: string | null;
  selectedCompany: CompanyDetailResource | null;
  moduleRows: Partial<Record<CompanyModule, ModuleRowResource[]>>;
  moduleNextOffsets: Partial<Record<CompanyModule, number | null>>;
  updateStatus: CompanyUpdateStatusResource;
  loginStatus: QccLoginStatusKind;
  reads: FollowedCompaniesReadStates;
  mutations: Record<FollowedCompaniesMutationLane, FollowedCompaniesMutationState>;
  dataVersion: number;
}

export function initialFollowedCompaniesState(): FollowedCompaniesState {
  return {
    overview: null,
    companies: [],
    companyNextOffset: null,
    companiesCapped: false,
    events: [],
    eventNextOffset: null,
    eventsCapped: false,
    selectedCreditCode: null,
    selectedCompany: null,
    moduleRows: {},
    moduleNextOffsets: {},
    updateStatus: idleUpdateStatus(),
    loginStatus: "loggedOut",
    reads: initialFollowedCompaniesReads(),
    mutations: {
      search: idleMutation(),
      follow: idleMutation(),
      membership: idleMutation(),
      update: idleMutation(),
    },
    dataVersion: 0,
  };
}

export function initialFollowedCompaniesReads(): FollowedCompaniesReadStates {
  return {
    overview: idleRead(),
    companies: idleRead(),
    events: idleRead(),
    detail: idleRead(),
    login: idleRead(),
    updateStatus: idleRead(),
    moduleRows: Object.fromEntries(
      COMPANY_MODULES.map((module) => [module, idleRead()]),
    ) as Record<CompanyModule, FollowedCompaniesRequestState>,
  };
}

export function softInvalidateFollowedCompaniesState(
  state: FollowedCompaniesState,
): FollowedCompaniesState {
  return {
    ...state,
    reads: {
      overview: settleRead(state.reads.overview),
      companies: settleRead(state.reads.companies),
      events: settleRead(state.reads.events),
      detail: settleRead(state.reads.detail),
      login: settleRead(state.reads.login),
      updateStatus: settleRead(state.reads.updateStatus),
      moduleRows: Object.fromEntries(COMPANY_MODULES.map((module) => (
        [module, settleRead(state.reads.moduleRows[module])]
      ))) as Record<CompanyModule, FollowedCompaniesRequestState>,
    },
    mutations: {
      search: settleMutation(state.mutations.search),
      follow: settleMutation(state.mutations.follow),
      membership: settleMutation(state.mutations.membership),
      update: settleMutation(state.mutations.update),
    },
  };
}

export function reduceFollowedCompaniesEvent(
  state: FollowedCompaniesState,
  event: EventEnvelope,
): FollowedCompaniesState | null {
  if (event.kind === "selectedChannel.followedCompanies.progress") {
    return { ...state, updateStatus: decodeCompanyUpdateStatusResource(event.payload) };
  }
  if (event.kind === "selectedChannel.followedCompanies.updated") {
    return { ...state, dataVersion: state.dataVersion + 1 };
  }
  return null;
}

function idleUpdateStatus(): CompanyUpdateStatusResource {
  return {
    status: "idle",
    runId: null,
    totalCompanies: 0,
    completedCompanies: 0,
    currentCompanyName: null,
    currentModule: null,
    stopRequested: false,
    errorCode: null,
    startedAtMs: null,
    finishedAtMs: null,
  };
}

function idleRead(): FollowedCompaniesRequestState {
  return { status: "idle", failure: null };
}

function idleMutation(): FollowedCompaniesMutationState {
  return { active: null, failure: null };
}

function settleRead(state: FollowedCompaniesRequestState): FollowedCompaniesRequestState {
  return state.status === "loading" ? { ...state, status: "idle" } : state;
}

function settleMutation(state: FollowedCompaniesMutationState): FollowedCompaniesMutationState {
  return state.active === null ? state : { ...state, active: null };
}
