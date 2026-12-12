import type { AccountSnapshot } from "../../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type {
  CompanyDetailResource,
  CompanyEventPageResource,
  CompanyEventQuery,
  CompanyListQuery,
  CompanyModule,
  CompanyPageResource,
  CompanyResource,
  CompanySearchResource,
  CompanyUpdateStatusResource,
  FollowCompaniesRequest,
  FollowedCompaniesClient,
  FollowedCompaniesOverviewResource,
  ModuleRowPageResource,
  QccLoginStatusResource,
} from "../../../local-backend/selected-channel/followed-companies/client";
import { LocalApiError } from "../../../local-backend/local-api-client";
import { createRequestId } from "../../../local-backend/request-id";
import {
  initialFollowedCompaniesReads,
  initialFollowedCompaniesState,
  softInvalidateFollowedCompaniesState,
  type FollowedCompaniesMutationLane,
  type FollowedCompaniesRequestState,
  type FollowedCompaniesState,
} from "./state";
import type { WorkbenchStore } from "../../workbench-store";
import { recordFailureHandler } from "../../../platform/error-diagnostics";

type RequestIdFactory = (prefix: string) => string;
const MAX_RETAINED_LIST_PAGES = 5;
type ReadTarget =
  | "overview"
  | "companies"
  | "events"
  | "detail"
  | "login"
  | "updateStatus"
  | { module: CompanyModule };

interface ReadOwner {
  abort: AbortController;
  key: string;
}

interface ControllerEpoch {
  account: string;
  serviceInstanceId: string;
  lifecycle: object;
}

interface StoredCompanyQuery {
  followed: boolean;
  limit: number;
}

interface StoredEventQuery {
  creditCode?: string;
  module?: CompanyModule;
  limit: number;
}

export class FollowedCompaniesController {
  readonly #client: FollowedCompaniesClient;
  readonly #store: WorkbenchStore;
  readonly #requestId: RequestIdFactory;
  #lifecycleEpoch: object = {};
  readonly #reads = new Map<string, ReadOwner>();
  readonly #readPromises = new Map<string, Promise<unknown>>();
  readonly #mutationOwners = new Map<FollowedCompaniesMutationLane, object>();
  readonly #mutationIds = new Map<
    FollowedCompaniesMutationLane,
    { intent: string; requestId: string }
  >();
  #companyQuery: StoredCompanyQuery | null = null;
  #eventQuery: StoredEventQuery | null = null;
  #retainedCompanyPages = 0;
  #retainedEventPages = 0;

  constructor(
    client: FollowedCompaniesClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.#client = client;
    this.#store = store;
    this.#requestId = requestId;
  }

  invalidate(): void {
    this.#discardOwners();
    this.#setFollowed(softInvalidateFollowedCompaniesState);
  }

  reset(): void {
    this.#discardOwners();
    this.#mutationIds.clear();
    this.#companyQuery = null;
    this.#eventQuery = null;
    this.#retainedCompanyPages = 0;
    this.#retainedEventPages = 0;
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: initialFollowedCompaniesState(),
      },
    }));
  }

  async load(): Promise<void> {
    this.#requireActive();
    await Promise.all([
      this.loadOverview(),
      this.loadCompanies({ followed: true }),
      this.loadEvents(),
      this.loadUpdateStatus(),
      this.checkLogin(),
    ]);
  }

  loadOverview(): Promise<FollowedCompaniesOverviewResource> {
    return this.#read("overview", "overview", "overview", (signal) => (
      this.#client.readFollowedCompaniesOverview(signal)
    ), (overview) => {
      this.#setFollowed((state) => ({ ...state, overview }));
    });
  }

  loadCompanies(
    query: CompanyListQuery = { followed: true },
    append = false,
  ): Promise<CompanyPageResource> {
    this.#requireActive();
    const normalized = normalizeCompanyQuery(query);
    const queryKey = stableKey(normalized);
    const state = this.#followedState();
    const mayAppend = append && stableKey(this.#companyQuery) === queryKey;
    if (mayAppend && this.#retainedCompanyPages >= MAX_RETAINED_LIST_PAGES) {
      return Promise.resolve({ data: [], nextOffset: null, total: state.companies.length });
    }
    const offset = mayAppend ? state.companyNextOffset : 0;
    if (mayAppend && offset === null) {
      return Promise.resolve({ data: [], nextOffset: null, total: state.companies.length });
    }
    const requestedOffset = offset ?? 0;
    const requestKey = `${queryKey}:${requestedOffset}`;
    const pending = this.#reusablePromise("companies", requestKey);
    if (pending) return pending as Promise<CompanyPageResource>;
    if (!mayAppend) this.#companyQuery = normalized;
    const operation = this.#read("companies", requestKey, "companies", async (signal) => {
      const page = await this.#client.listFollowedCompanies(
        { ...normalized, offset: requestedOffset },
        signal,
      );
      validatePageProgress(page, requestedOffset);
      return page;
    }, (page) => {
      if (stableKey(this.#companyQuery) !== queryKey) return;
      const retainedPages = mayAppend ? this.#retainedCompanyPages + 1 : 1;
      this.#setFollowed((current) => ({
        ...current,
        companies: mayAppend ? mergeCompanies(current.companies, page.data) : page.data,
        companyNextOffset: cappedNextOffset(page.nextOffset, retainedPages),
        companiesCapped: retainedPages >= MAX_RETAINED_LIST_PAGES
          && page.nextOffset !== null,
      }));
      this.#retainedCompanyPages = retainedPages;
    }, (error) => {
      if (isContractError(error)) {
        this.#setFollowed((current) => ({ ...current, companyNextOffset: null }));
      }
    });
    return this.#trackPromise(`companies:${requestKey}`, operation);
  }

  loadEvents(
    query: CompanyEventQuery = {},
    append = false,
  ): Promise<CompanyEventPageResource> {
    this.#requireActive();
    const normalized = normalizeEventQuery(query);
    const queryKey = stableKey(normalized);
    const state = this.#followedState();
    const mayAppend = append && stableKey(this.#eventQuery) === queryKey;
    if (mayAppend && this.#retainedEventPages >= MAX_RETAINED_LIST_PAGES) {
      return Promise.resolve({ data: [], nextOffset: null, total: state.events.length });
    }
    const offset = mayAppend ? state.eventNextOffset : 0;
    if (mayAppend && offset === null) {
      return Promise.resolve({ data: [], nextOffset: null, total: state.events.length });
    }
    const requestedOffset = offset ?? 0;
    const requestKey = `${queryKey}:${requestedOffset}`;
    const pending = this.#reusablePromise("events", requestKey);
    if (pending) return pending as Promise<CompanyEventPageResource>;
    if (!mayAppend) this.#eventQuery = normalized;
    const operation = this.#read("events", requestKey, "events", async (signal) => {
      const page = await this.#client.listFollowedCompanyEvents(
        { ...normalized, offset: requestedOffset },
        signal,
      );
      validatePageProgress(page, requestedOffset);
      return page;
    }, (page) => {
      if (stableKey(this.#eventQuery) !== queryKey) return;
      const retainedPages = mayAppend ? this.#retainedEventPages + 1 : 1;
      this.#setFollowed((current) => ({
        ...current,
        events: mayAppend ? mergeEvents(current.events, page.data) : page.data,
        eventNextOffset: cappedNextOffset(page.nextOffset, retainedPages),
        eventsCapped: retainedPages >= MAX_RETAINED_LIST_PAGES
          && page.nextOffset !== null,
      }));
      this.#retainedEventPages = retainedPages;
    }, (error) => {
      if (isContractError(error)) {
        this.#setFollowed((current) => ({ ...current, eventNextOffset: null }));
      }
    });
    return this.#trackPromise(`events:${requestKey}`, operation);
  }

  loadCompany(creditCode: string): Promise<CompanyDetailResource> {
    return this.#read("detail", creditCode, "detail", (signal) => (
      this.#client.readFollowedCompany(creditCode, signal)
    ), (selectedCompany) => {
      this.#abortModuleReads();
      this.#setFollowed((state) => ({
        ...state,
        selectedCreditCode: creditCode,
        selectedCompany,
        moduleRows: {},
        moduleNextOffsets: {},
        reads: {
          ...state.reads,
          moduleRows: initialFollowedCompaniesReads().moduleRows,
        },
      }));
    });
  }

  loadModuleRows(
    creditCode: string,
    module: CompanyModule,
    append = false,
  ): Promise<ModuleRowPageResource> {
    const current = this.#followedState();
    const offset = append ? current.moduleNextOffsets[module] : 0;
    if (append && offset === null) {
      return Promise.resolve({
        data: [], nextOffset: null, total: current.moduleRows[module]?.length ?? 0,
      });
    }
    const requestedOffset = offset ?? 0;
    const resource = `module:${module}`;
    const key = `${creditCode}:${requestedOffset}`;
    const pending = this.#reusablePromise(resource, key);
    if (pending) return pending as Promise<ModuleRowPageResource>;
    const operation = this.#read(resource, key, { module }, async (signal) => {
      const page = await this.#client.listFollowedCompanyModuleRows(
        creditCode, module, requestedOffset, 50, signal,
      );
      validatePageProgress(page, requestedOffset);
      return page;
    }, (page) => {
      if (this.#followedState().selectedCreditCode !== creditCode) return;
      this.#setFollowed((state) => ({
        ...state,
        moduleRows: {
          ...state.moduleRows,
          [module]: append
            ? mergeRows(state.moduleRows[module] ?? [], page.data)
            : page.data,
        },
        moduleNextOffsets: { ...state.moduleNextOffsets, [module]: page.nextOffset },
      }));
    }, (error) => {
      if (isContractError(error)) {
        this.#setFollowed((state) => ({
          ...state,
          moduleNextOffsets: { ...state.moduleNextOffsets, [module]: null },
        }));
      }
    });
    return this.#trackPromise(`${resource}:${key}`, operation);
  }

  loadUpdateStatus(): Promise<CompanyUpdateStatusResource> {
    return this.#read("update-status", "current", "updateStatus", (signal) => (
      this.#client.readFollowedCompaniesUpdateStatus(signal)
    ), (updateStatus) => {
      this.#setFollowed((state) => ({ ...state, updateStatus }));
    });
  }

  checkLogin(): Promise<QccLoginStatusResource> {
    return this.#read("login-status", "current", "login", (signal) => (
      this.#client.readQccLoginStatus(signal)
    ), (resource) => {
      this.#setFollowed((state) => ({ ...state, loginStatus: resource.status }));
    });
  }

  prepareLogin(): Promise<QccLoginStatusResource> {
    return this.#mutation("membership", "qcc:prepare-login", (requestId) => (
      this.#client.prepareQccLogin(requestId)
    ), (resource) => {
      this.#setFollowed((state) => ({ ...state, loginStatus: resource.status }));
    });
  }

  finishLogin(): Promise<QccLoginStatusResource> {
    return this.#mutation("membership", "qcc:finish-login", (requestId) => (
      this.#client.finishQccLogin(requestId)
    ), (resource) => {
      this.#setFollowed((state) => ({ ...state, loginStatus: resource.status }));
    });
  }

  search(lines: string[]): Promise<CompanySearchResource> {
    return this.#mutation("search", stableKey(lines), (requestId) => (
      this.#client.searchFollowedCompanies(lines, requestId)
    ));
  }

  follow(request: FollowCompaniesRequest): Promise<CompanyPageResource> {
    return this.#mutation("follow", stableKey(request), (requestId) => (
      this.#client.followCompanies(request, requestId)
    ), () => {
      this.#scheduleCurrentRefresh();
    });
  }

  unfollow(creditCode: string): Promise<CompanyResource> {
    return this.#mutation("membership", `unfollow:${creditCode}`, (requestId) => (
      this.#client.unfollowCompany(creditCode, requestId)
    ), () => {
      this.#scheduleCurrentRefresh();
    });
  }

  startUpdate(): Promise<CompanyUpdateStatusResource> {
    return this.#mutation("update", "start", (requestId) => (
      this.#client.startFollowedCompaniesUpdate(requestId)
    ), (updateStatus) => {
      this.#setFollowed((state) => ({ ...state, updateStatus }));
    });
  }

  stopUpdate(): Promise<CompanyUpdateStatusResource> {
    return this.#mutation("update", "stop", (requestId) => (
      this.#client.stopFollowedCompaniesUpdate(requestId)
    ), (updateStatus) => {
      this.#setFollowed((state) => ({ ...state, updateStatus }));
    });
  }

  resumeUpdate(runId: string): Promise<CompanyUpdateStatusResource> {
    return this.#mutation("update", `resume:${runId}`, (requestId) => (
      this.#client.resumeFollowedCompaniesUpdate(runId, requestId)
    ), (updateStatus) => {
      this.#setFollowed((state) => ({ ...state, updateStatus }));
    });
  }

  async handleUpdated(): Promise<void> {
    await this.#refreshCurrentData();
  }

  async #read<T>(
    resource: string,
    key: string,
    target: ReadTarget,
    execute: (signal: AbortSignal) => Promise<T>,
    commit: (value: T) => void,
    onError: (error: unknown) => void = () => undefined,
  ): Promise<T> {
    const epoch = this.#epoch();
    const previous = this.#reads.get(resource);
    if (previous) {
      previous.abort.abort();
      this.#readPromises.delete(`${resource}:${previous.key}`);
    }
    const owner: ReadOwner = { abort: new AbortController(), key };
    this.#reads.set(resource, owner);
    this.#setRead(target, {
      status: "loading",
      failure: readState(this.#followedState(), target).failure,
    });
    try {
      const value = await execute(owner.abort.signal);
      if (this.#readIsCurrent(resource, owner, epoch)) {
        commit(value);
        this.#setRead(target, { status: "ready", failure: null });
      }
      return value;
    } catch (error) {
      if (!owner.abort.signal.aborted && this.#readIsCurrent(resource, owner, epoch)) {
        onError(error);
        this.#setRead(target, { status: "error", failure: readFailure(error, target) });
      }
      throw error;
    } finally {
      if (this.#reads.get(resource) === owner) this.#reads.delete(resource);
    }
  }

  async #mutation<T>(
    lane: FollowedCompaniesMutationLane,
    intent: string,
    execute: (requestId: string) => Promise<T>,
    commit: (value: T) => void = () => undefined,
  ): Promise<T> {
    const epoch = this.#epoch();
    if (this.#mutationOwners.has(lane)) throw requestInFlight();
    const owner = {};
    this.#mutationOwners.set(lane, owner);
    const previous = this.#mutationIds.get(lane);
    const requestId = previous?.intent === intent
      ? previous.requestId
      : this.#requestId(`followed-companies-${lane}`);
    const identity = { intent, requestId };
    this.#mutationIds.set(lane, identity);
    this.#setMutation(lane, {
      active: intent,
      failure: this.#followedState().mutations[lane].failure,
    });
    try {
      const value = await execute(requestId);
      if (this.#mutationIsCurrent(lane, owner, epoch)) {
        if (this.#mutationIds.get(lane) === identity) this.#mutationIds.delete(lane);
        commit(value);
        this.#setMutation(lane, { active: intent, failure: null });
      }
      return value;
    } catch (error) {
      if (this.#mutationIsCurrent(lane, owner, epoch)) {
        this.#setMutation(lane, {
          active: intent,
          failure: mutationFailure(error, lane),
        });
      }
      throw error;
    } finally {
      if (this.#mutationOwners.get(lane) === owner) {
        this.#mutationOwners.delete(lane);
        if (this.#epochIsCurrent(epoch)) {
          this.#setMutation(lane, {
            active: null,
            failure: this.#followedState().mutations[lane].failure,
          });
        }
      }
    }
  }

  #refreshCurrentData(): Promise<void> {
    const companyQuery = this.#companyQuery ?? normalizeCompanyQuery({ followed: true });
    const eventQuery = this.#eventQuery ?? normalizeEventQuery({});
    return Promise.all([
      this.loadOverview(),
      this.loadCompanies(companyQuery),
      this.loadEvents(eventQuery),
      this.loadUpdateStatus(),
    ]).then(() => undefined);
  }

  #scheduleCurrentRefresh(): void {
    const companyQuery = this.#companyQuery ?? normalizeCompanyQuery({ followed: true });
    const eventQuery = this.#eventQuery ?? normalizeEventQuery({});
    void Promise.all([
      this.loadOverview(),
      this.loadCompanies(companyQuery),
      this.loadEvents(eventQuery),
    ]).catch(recordFailureHandler("followed-companies.refresh"));
  }

  #reusablePromise(resource: string, key: string): Promise<unknown> | null {
    const mapKey = `${resource}:${key}`;
    const pending = this.#readPromises.get(mapKey);
    if (!pending) return null;
    const owner = this.#reads.get(resource);
    if (owner?.key === key && !owner.abort.signal.aborted) return pending;
    this.#readPromises.delete(mapKey);
    return null;
  }

  #trackPromise<T>(mapKey: string, operation: Promise<T>): Promise<T> {
    this.#readPromises.set(mapKey, operation);
    void operation.finally(() => {
      if (this.#readPromises.get(mapKey) === operation) this.#readPromises.delete(mapKey);
    }).catch(recordFailureHandler("followed-companies.read.cleanup"));
    return operation;
  }

  #abortModuleReads(): void {
    for (const [resource, owner] of this.#reads) {
      if (resource.startsWith("module:")) {
        owner.abort.abort();
        this.#reads.delete(resource);
      }
    }
    for (const key of this.#readPromises.keys()) {
      if (key.startsWith("module:")) this.#readPromises.delete(key);
    }
  }

  #discardOwners(): void {
    this.#lifecycleEpoch = {};
    for (const owner of this.#reads.values()) owner.abort.abort();
    this.#reads.clear();
    this.#readPromises.clear();
    this.#mutationOwners.clear();
  }

  #setRead(target: ReadTarget, value: FollowedCompaniesRequestState): void {
    this.#setFollowed((state) => ({
      ...state,
      reads: typeof target === "string"
        ? { ...state.reads, [target]: value }
        : {
            ...state.reads,
            moduleRows: { ...state.reads.moduleRows, [target.module]: value },
          },
    }));
  }

  #setMutation(
    lane: FollowedCompaniesMutationLane,
    value: FollowedCompaniesState["mutations"][FollowedCompaniesMutationLane],
  ): void {
    this.#setFollowed((state) => ({
      ...state,
      mutations: { ...state.mutations, [lane]: value },
    }));
  }

  #epoch(): ControllerEpoch {
    const state = this.#requireActive();
    return {
      account: accountIdentity(state.account),
      serviceInstanceId: state.serviceInstanceId,
      lifecycle: this.#lifecycleEpoch,
    };
  }

  #readIsCurrent(resource: string, owner: ReadOwner, epoch: ControllerEpoch): boolean {
    return this.#reads.get(resource) === owner && this.#epochIsCurrent(epoch);
  }

  #mutationIsCurrent(
    lane: FollowedCompaniesMutationLane,
    owner: object,
    epoch: ControllerEpoch,
  ): boolean {
    return this.#mutationOwners.get(lane) === owner && this.#epochIsCurrent(epoch);
  }

  #epochIsCurrent(epoch: ControllerEpoch): boolean {
    const state = this.#store.getState();
    return epoch.lifecycle === this.#lifecycleEpoch
      && state.account.access === "active"
      && accountIdentity(state.account) === epoch.account
      && state.serviceInstanceId === epoch.serviceInstanceId;
  }

  #requireActive() {
    const state = this.#store.getState();
    if (state.account.access !== "active" || state.serviceInstanceId === null) {
      throw new LocalApiError(401, {
        code: "account_required",
        message: "Cata sign-in is required.",
        action: "Sign in and retry.",
      });
    }
    return { ...state, serviceInstanceId: state.serviceInstanceId };
  }

  #followedState(): FollowedCompaniesState {
    return this.#store.getState().selectedChannel.followedCompanies;
  }

  #setFollowed(update: (state: FollowedCompaniesState) => FollowedCompaniesState): void {
    this.#store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        followedCompanies: update(state.selectedChannel.followedCompanies),
      },
    }));
  }
}

function normalizeCompanyQuery(query: CompanyListQuery): StoredCompanyQuery {
  return { followed: query.followed ?? true, limit: query.limit ?? 50 };
}

function cappedNextOffset(nextOffset: number | null, retainedPages: number): number | null {
  return retainedPages >= MAX_RETAINED_LIST_PAGES ? null : nextOffset;
}

function normalizeEventQuery(query: CompanyEventQuery): StoredEventQuery {
  return {
    ...(query.creditCode === undefined ? {} : { creditCode: query.creditCode }),
    ...(query.module === undefined ? {} : { module: query.module }),
    limit: query.limit ?? 50,
  };
}

function validatePageProgress(
  page: { nextOffset: number | null; total: number },
  requestedOffset: number,
): void {
  if (
    page.nextOffset !== null
    && (page.nextOffset <= requestedOffset || page.nextOffset > page.total)
  ) {
    throw LocalApiError.contract();
  }
}

function accountIdentity(account: AccountSnapshot): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function mergeCompanies(current: CompanyResource[], incoming: CompanyResource[]): CompanyResource[] {
  const byCode = new Map(current.map((company) => [company.unifiedSocialCreditCode, company]));
  for (const company of incoming) byCode.set(company.unifiedSocialCreditCode, company);
  return [...byCode.values()];
}

function mergeEvents<T extends { eventId: string }>(current: T[], incoming: T[]): T[] {
  const byId = new Map(current.map((event) => [event.eventId, event]));
  for (const event of incoming) byId.set(event.eventId, event);
  return [...byId.values()];
}

function mergeRows<T extends { rowId: string }>(current: T[], incoming: T[]): T[] {
  const byId = new Map(current.map((row) => [row.rowId, row]));
  for (const row of incoming) byId.set(row.rowId, row);
  return [...byId.values()];
}

function stableKey(value: unknown): string {
  return JSON.stringify(value);
}

function requestInFlight(): LocalApiError {
  return new LocalApiError(409, {
    code: "request_in_flight",
    message: "A followed companies mutation is already in flight.",
    action: "Wait for the current followed companies operation to finish.",
  });
}

function isContractError(error: unknown): boolean {
  return error instanceof LocalApiError && error.code === "response_contract_invalid";
}

function readFailure(error: unknown, target: ReadTarget): AppFailure {
  const operation = typeof target === "string" ? target : `module-${target.module}`;
  return presentFollowedCompaniesFailure(toAppFailure(error, {
    status: null,
    code: "followed_companies_read_failed",
    message: "Followed-company data could not be loaded.",
    action: `Retry the ${operation} read.`,
    retryable: null,
    diagnostic: null,
  }));
}

function readState(
  state: FollowedCompaniesState,
  target: ReadTarget,
): FollowedCompaniesRequestState {
  return typeof target === "string"
    ? state.reads[target]
    : state.reads.moduleRows[target.module];
}

function mutationFailure(
  error: unknown,
  lane: FollowedCompaniesMutationLane,
): AppFailure {
  return presentFollowedCompaniesFailure(toAppFailure(error, {
    status: null,
    code: "followed_companies_mutation_failed",
    message: "The followed-company operation could not be completed.",
    action: `Retry the ${lane} operation.`,
    retryable: null,
    diagnostic: null,
  }));
}

function presentFollowedCompaniesFailure(failure: AppFailure): AppFailure {
  return failure.code === "followed_companies_unavailable"
    ? {
        ...failure,
        message: "关注企业功能暂时不可用。",
        action: "请重启 Cata 后重试。",
      }
    : failure;
}
