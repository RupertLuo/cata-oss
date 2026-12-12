import type {
  MeetingClient,
  MeetingAddSourcesRequest,
  MeetingDetailResource,
  MeetingEditRequest,
  MeetingGenerateRequest,
  MeetingImportRequest,
  MeetingLiveStartRequest,
  MeetingSourcesRequest,
} from "../../local-backend/meeting";
import type { EventEnvelope } from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { createRequestId } from "../../local-backend/request-id";
import type { WorkbenchStore } from "../workbench-store";
import { initialMeetingState, type MeetingState } from "./state";
import { recordFailure, recordFailureHandler } from "../../platform/error-diagnostics";

type RequestIdFactory = (prefix: string) => string;

const MEETING_UPDATE_SETTLE_MS = 32;

export class MeetingController {
  readonly #client: MeetingClient;
  readonly #store: WorkbenchStore;
  readonly #requestId: RequestIdFactory;
  #visited = false;
  #readGeneration = 0;
  #archivedReadGeneration = 0;
  #listRefreshGeneration = 0;
  #readAbort: AbortController | null = null;
  #archivedReadAbort: AbortController | null = null;
  #archivedLoaded = false;
  #mutationOwner: object | null = null;
  #mutationTargetMeetingId: string | null = null;
  #updatedRefresh: Promise<void> | null = null;
  #updatedDirty = false;
  #updatedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  #lifecycleEpoch: object = {};

  constructor(
    client: MeetingClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.#client = client;
    this.#store = store;
    this.#requestId = requestId;
  }

  visit(): Promise<void> {
    this.#visited = true;
    return this.load();
  }

  load(): Promise<void> {
    return this.#refreshAuthority(false);
  }

  async loadArchived(): Promise<void> {
    this.#archivedReadAbort?.abort();
    const abort = new AbortController();
    this.#archivedReadAbort = abort;
    const generation = ++this.#archivedReadGeneration;
      this.#update((state) => ({
      ...state,
      archivedLoading: true,
      archivedReadFailure: null,
    }));
    try {
      const result = await this.#client.list("", true, abort.signal);
      if (this.#archivedReadGeneration !== generation || abort.signal.aborted) return;
      this.#update((state) => ({
        ...state,
        archivedList: result.data,
        archivedLoading: false,
        archivedReadFailure: null,
      }));
      this.#archivedLoaded = true;
    } catch (error) {
      if (abort.signal.aborted || this.#archivedReadGeneration !== generation) return;
      this.#update((state) => ({
        ...state,
        archivedLoading: false,
        archivedReadFailure: meetingFailure(
          error,
          "archived_meetings_read_failed",
          "Archived meetings could not be loaded.",
        ),
      }));
      throw error;
    } finally {
      if (this.#archivedReadAbort === abort) this.#archivedReadAbort = null;
    }
  }

  select(meetingId: string): Promise<void> {
    const retiresMutation = this.#mutationTargetMeetingId !== null
      && this.#mutationTargetMeetingId !== meetingId;
    if (retiresMutation) {
      this.#mutationOwner = null;
      this.#mutationTargetMeetingId = null;
    }
    this.#update((state) => ({
      ...state,
      selectedId: meetingId,
      selected: state.selected?.meetingId === meetingId ? state.selected : null,
      operationError: state.selectedId === meetingId ? state.operationError : null,
      mutation: retiresMutation ? null : state.mutation,
    }));
    return this.#readSelected(meetingId);
  }

  clearSelection(): void {
    this.#retireRead();
    const retiresMutation = this.#mutationTargetMeetingId !== null;
    if (retiresMutation) {
      this.#mutationOwner = null;
      this.#mutationTargetMeetingId = null;
    }
    this.#update((state) => ({
      ...state,
      selectedId: null,
      selected: null,
      loading: false,
      mutation: retiresMutation ? null : state.mutation,
      operationError: null,
      readFailure: null,
    }));
  }

  setQuery(query: string): Promise<void> {
    this.#update((state) => ({ ...state, query }));
    return this.load();
  }

  setTrash(trash: boolean): Promise<void> {
    const retiresMutation = this.#mutationTargetMeetingId !== null;
    if (retiresMutation) {
      this.#mutationOwner = null;
      this.#mutationTargetMeetingId = null;
    }
    this.#update((state) => ({
      ...state,
      trash,
      selectedId: null,
      selected: null,
      mutation: retiresMutation ? null : state.mutation,
      operationError: null,
    }));
    return this.load();
  }

  acceptUpdated(): Promise<void> {
    this.#clearUpdatedRefreshTimer();
    if (!this.#visited) return Promise.resolve();
    if (this.#updatedRefresh) {
      this.#updatedDirty = true;
      return this.#updatedRefresh;
    }
    let wrapped: Promise<void>;
    const run = async () => {
      do {
        this.#updatedDirty = false;
        await Promise.all([
          this.#refreshAuthority(true),
          this.#archivedLoaded ? this.loadArchived() : Promise.resolve(),
        ]);
      } while (this.#updatedRefresh === wrapped && this.#updatedDirty);
    };
    wrapped = run().finally(() => {
      if (this.#updatedRefresh === wrapped) this.#updatedRefresh = null;
    });
    this.#updatedRefresh = wrapped;
    return wrapped;
  }

  acceptAppliedEvents(events: readonly EventEnvelope[]): void {
    if (!events.some((event) => event.kind === "meeting.updated")) return;
    if (!this.#visited) return;
    if (this.#updatedRefresh) {
      this.#updatedDirty = true;
      return;
    }
    this.#clearUpdatedRefreshTimer();
    this.#updatedRefreshTimer = setTimeout(() => {
      this.#updatedRefreshTimer = null;
      void this.acceptUpdated().catch(recordFailureHandler("meeting.updated.accept"));
    }, MEETING_UPDATE_SETTLE_MS);
  }

  invalidate(): void {
    this.#lifecycleEpoch = {};
    this.#retireRead();
    this.#archivedReadAbort?.abort();
    this.#archivedReadAbort = null;
    this.#archivedReadGeneration += 1;
    this.#archivedLoaded = false;
    this.#mutationOwner = null;
    this.#mutationTargetMeetingId = null;
    this.#listRefreshGeneration += 1;
    this.#updatedRefresh = null;
    this.#updatedDirty = false;
    this.#clearUpdatedRefreshTimer();
  }

  hardReset(): void {
    this.invalidate();
    this.#store.setState({ meeting: initialMeetingState() });
  }

  import(request: MeetingImportRequest): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-import", (requestId) =>
      this.#client.import(request, requestId));
  }

  confirmSources(
    meetingId: string,
    request: MeetingSourcesRequest,
  ): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-sources", (requestId) =>
      this.#client.confirmSources(meetingId, request, requestId), meetingId);
  }

  addSources(
    meetingId: string,
    request: MeetingAddSourcesRequest,
  ): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-sources-add", (requestId) =>
      this.#client.addSources(meetingId, request, requestId), meetingId);
  }

  removeSource(meetingId: string, sourceId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-source-remove", (requestId) =>
      this.#client.removeSource(meetingId, sourceId, requestId), meetingId);
  }

  rename(meetingId: string, title: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-rename", (requestId) =>
      this.#client.rename(meetingId, { title }, requestId), meetingId);
  }

  startLive(request: MeetingLiveStartRequest): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-live-start", (requestId) =>
      this.#client.startLive(request, requestId));
  }

  pauseLive(meetingId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-live-pause", (requestId) =>
      this.#client.pauseLive(meetingId, requestId), meetingId);
  }

  resumeLive(meetingId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-live-resume", (requestId) =>
      this.#client.resumeLive(meetingId, requestId), meetingId);
  }

  stopLive(meetingId: string): Promise<MeetingDetailResource> {
    return this.#recoverableLiveMutation("meeting-live-stop", (requestId) =>
      this.#client.stopLive(meetingId, requestId), meetingId);
  }

  retryLiveSave(meetingId: string): Promise<MeetingDetailResource> {
    return this.#recoverableLiveMutation("meeting-live-retry-save", (requestId) =>
      this.#client.retryLiveSave(meetingId, requestId), meetingId);
  }

  generate(
    meetingId: string,
    request: MeetingGenerateRequest,
  ): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-generate", (requestId) =>
      this.#client.generate(meetingId, request, requestId), meetingId);
  }

  continueJob(meetingId: string, jobId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-continue", (requestId) =>
      this.#client.continueJob(meetingId, jobId, requestId), meetingId);
  }

  stopJob(meetingId: string, jobId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-stop", (requestId) =>
      this.#client.stopJob(meetingId, jobId, requestId), meetingId);
  }

  replyJob(
    meetingId: string,
    jobId: string,
    response: string,
  ): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-reply", (requestId) =>
      this.#client.replyJob(meetingId, jobId, response, requestId), meetingId);
  }

  abandonJob(meetingId: string, jobId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-abandon", (requestId) =>
      this.#client.abandonJob(meetingId, jobId, requestId), meetingId);
  }

  editMinutes(
    meetingId: string,
    versionId: string,
    request: MeetingEditRequest,
  ): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-edit", (requestId) =>
      this.#client.editMinutes(meetingId, versionId, request, requestId), meetingId);
  }

  trash(meetingId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-trash", (requestId) =>
      this.#client.trash(meetingId, requestId), meetingId);
  }

  restore(meetingId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-restore", (requestId) =>
      this.#client.restore(meetingId, requestId), meetingId);
  }

  permanentlyDelete(meetingId: string): Promise<MeetingDetailResource> {
    return this.#mutate("meeting-delete", (requestId) =>
      this.#client.permanentlyDelete(meetingId, requestId), meetingId);
  }

  async #refreshAuthority(
    background: boolean,
    clearOperationError = background,
  ): Promise<void> {
    const state = this.#state();
    const { abort, epoch, generation } = this.#beginRead();
    if (!background) {
      this.#update((current) => ({ ...current, loading: true, readFailure: null }));
    }
    try {
      const [list, selected] = await Promise.all([
        this.#client.list(state.query.trim(), state.trash, abort.signal),
        state.selectedId
          ? this.#client.detail(state.selectedId, abort.signal)
          : Promise.resolve(null),
      ]);
      if (!this.#isCurrentRead(generation, epoch)) return;
      this.#update((current) => ({
        ...current,
        list: list.data,
        selected: current.selectedId === state.selectedId ? selected : current.selected,
        loading: false,
        operationError: clearOperationError && current.operationError === state.operationError
          ? null
          : current.operationError,
        readFailure: null,
      }));
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrentRead(generation, epoch)) return;
      this.#update((current) => ({
        ...current,
        loading: false,
        readFailure: meetingFailure(error, "meeting_read_failed", "Meetings could not be loaded."),
      }));
      throw error;
    } finally {
      if (this.#readAbort === abort) this.#readAbort = null;
    }
  }

  async #readSelected(meetingId: string): Promise<void> {
    const { abort, epoch, generation } = this.#beginRead();
    this.#update((state) => ({ ...state, loading: true, readFailure: null }));
    try {
      const detail = await this.#client.detail(meetingId, abort.signal);
      if (!this.#isCurrentRead(generation, epoch) || this.#state().selectedId !== meetingId) return;
      this.#update((state) => ({
        ...state,
        selected: detail,
        loading: false,
        readFailure: null,
      }));
    } catch (error) {
      if (abort.signal.aborted || !this.#isCurrentRead(generation, epoch)) return;
      this.#update((state) => ({
        ...state,
        loading: false,
        readFailure: meetingFailure(error, "meeting_detail_failed", "The meeting could not be loaded."),
      }));
      throw error;
    } finally {
      if (this.#readAbort === abort) this.#readAbort = null;
    }
  }

  async #mutate(
    name: string,
    operation: (requestId: string) => Promise<MeetingDetailResource>,
    targetMeetingId: string | null = null,
  ): Promise<MeetingDetailResource> {
    const owner = {};
    const epoch = this.#lifecycleEpoch;
    this.#mutationOwner = owner;
    this.#mutationTargetMeetingId = targetMeetingId;
    this.#update((state) => ({
      ...state,
      mutation: name,
    }));
    try {
      const detail = await operation(this.#requestId(name));
      if (!this.#mutationIsCurrent(owner, epoch)) {
        await this.#refreshList(null, epoch);
        return detail;
      }
      const updatesSelection = targetMeetingId === null
        || this.#state().selectedId === targetMeetingId;
      if (updatesSelection) this.#retireRead();
      this.#update((state) => ({
        ...state,
        selectedId: targetMeetingId === null || state.selectedId === targetMeetingId
          ? detail.meetingId
          : state.selectedId,
        selected: targetMeetingId === null || state.selectedId === targetMeetingId
          ? detail
          : state.selected,
        loading: updatesSelection ? false : state.loading,
        mutation: null,
        operationError: null,
      }));
      await this.#refreshList(owner, epoch);
      return detail;
    } catch (error) {
      if (this.#mutationIsCurrent(owner, epoch)) {
        this.#update((state) => ({
          ...state,
          mutation: null,
          operationError: {
            name,
            failure: meetingFailure(error, "meeting_operation_failed", "The meeting operation failed."),
          },
        }));
      }
      throw error;
    } finally {
      if (this.#mutationIsCurrent(owner, epoch)) {
        this.#mutationOwner = null;
        this.#mutationTargetMeetingId = null;
      }
    }
  }

  async #recoverableLiveMutation(
    name: string,
    operation: (requestId: string) => Promise<MeetingDetailResource>,
    targetMeetingId: string,
  ): Promise<MeetingDetailResource> {
    try {
      return await this.#mutate(name, operation, targetMeetingId);
    } catch (error) {
      try {
        await this.#refreshAuthority(true, false);
      } catch (refreshError) {
        recordFailure("meeting.live.refresh-authority", refreshError);
      }
      throw error;
    }
  }

  async #refreshList(owner: object | null, epoch: object): Promise<void> {
    if (epoch !== this.#lifecycleEpoch) return;
    const state = this.#state();
    const generation = this.#readGeneration;
    const listGeneration = ++this.#listRefreshGeneration;
    try {
      const list = await this.#client.list(state.query.trim(), state.trash);
      if (
        (owner !== null
          ? !this.#mutationIsCurrent(owner, epoch)
          : epoch !== this.#lifecycleEpoch)
        || listGeneration !== this.#listRefreshGeneration
        || generation !== this.#readGeneration
        || this.#state().query !== state.query
        || this.#state().trash !== state.trash
      ) return;
      this.#update((current) => ({
        ...current,
        list: list.data,
        readFailure: current.readFailure,
      }));
    } catch (error) {
      recordFailure("meeting.list.refresh", error);
      if (
        (owner !== null
          ? !this.#mutationIsCurrent(owner, epoch)
          : epoch !== this.#lifecycleEpoch)
        || listGeneration !== this.#listRefreshGeneration
        || generation !== this.#readGeneration
        || this.#state().query !== state.query
        || this.#state().trash !== state.trash
      ) return;
      this.#update((current) => ({
        ...current,
        readFailure: current.readFailure === null
          ? meetingFailure(
              error,
              "meeting_list_refresh_failed",
              "The meeting list could not be refreshed.",
            )
          : current.readFailure,
      }));
    }
  }

  #beginRead(): { abort: AbortController; epoch: object; generation: number } {
    this.#readAbort?.abort();
    const abort = new AbortController();
    this.#readAbort = abort;
    return { abort, epoch: this.#lifecycleEpoch, generation: ++this.#readGeneration };
  }

  #retireRead(): void {
    this.#readGeneration += 1;
    this.#readAbort?.abort();
    this.#readAbort = null;
  }

  #isCurrentRead(generation: number, epoch: object): boolean {
    return generation === this.#readGeneration && epoch === this.#lifecycleEpoch;
  }

  #mutationIsCurrent(owner: object, epoch: object): boolean {
    return this.#mutationOwner === owner && epoch === this.#lifecycleEpoch;
  }

  #state(): MeetingState {
    return this.#store.getState().meeting;
  }

  #update(update: (state: MeetingState) => MeetingState): void {
    this.#store.setState((state) => ({ meeting: update(state.meeting) }));
  }

  #clearUpdatedRefreshTimer(): void {
    if (this.#updatedRefreshTimer === null) return;
    clearTimeout(this.#updatedRefreshTimer);
    this.#updatedRefreshTimer = null;
  }
}

function meetingFailure(error: unknown, code: string, message: string): AppFailure {
  const failure = toAppFailure(error, {
    status: null,
    code,
    message,
    action: "Retry the meeting operation.",
    retryable: null,
    diagnostic: null,
  });
  return failure.code === "meeting_unavailable"
    ? {
        ...failure,
        message: "会议功能暂时不可用。",
        action: "请重启 Cata 后重试。",
      }
    : failure;
}
