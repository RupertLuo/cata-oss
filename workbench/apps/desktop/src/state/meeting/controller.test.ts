import { describe, expect, it, vi } from "vitest";

import type {
  MeetingClient,
  MeetingDetailResource,
  MeetingSummaryResource,
} from "../../local-backend/meeting";
import { LocalApiError } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import { MeetingController } from "./controller";

const first = summary("a", "第一次会议");
const second = summary("b", "第二次会议");

describe("MeetingController", () => {
  it("loads archived meetings without changing the active meeting list", async () => {
    const archived = { ...first, lifecycle: "trashed" as const };
    const list = vi.fn().mockResolvedValue({ data: [archived] });
    const { client, controller, store } = setup({ list });

    await controller.loadArchived();

    expect(list).toHaveBeenCalledWith("", true, expect.any(AbortSignal));
    expect(store.getState().meeting.archivedList).toEqual([archived]);
    expect(store.getState().meeting.list).toEqual([]);
  });

  it("loads only after Meeting is visited and keeps the selected detail authoritative", async () => {
    const { client, controller, store } = setup({
      list: vi.fn().mockResolvedValue({ data: [first, second] }),
      detail: vi.fn().mockResolvedValue(detail(first)),
    });

    await controller.acceptUpdated();
    expect(client.list).not.toHaveBeenCalled();

    await controller.visit();
    await controller.select(first.meetingId);

    expect(client.list).toHaveBeenCalledWith("", false, expect.any(AbortSignal));
    expect(client.detail).toHaveBeenCalledWith(first.meetingId, expect.any(AbortSignal));
    expect(store.getState().meeting).toMatchObject({
      list: [first, second],
      selectedId: first.meetingId,
      selected: detail(first),
      loading: false,
      readFailure: null,
    });
    expect(store.getState().activeThreadId).toBeNull();
  });

  it("runs one trailing authority refresh when updated arrives during refresh", async () => {
    const pendingList = deferred<{ data: MeetingSummaryResource[] }>();
    const trailingList = deferred<{ data: MeetingSummaryResource[] }>();
    const list = vi.fn()
      .mockResolvedValueOnce({ data: [first] })
      .mockImplementationOnce(() => pendingList.promise)
      .mockImplementationOnce(() => trailingList.promise);
    const { controller, client, store } = setup({ list });
    await controller.visit();

    const refresh = controller.acceptUpdated();
    controller.acceptAppliedEvents([{
      serviceInstanceId: "runtime-1",
      sequence: 1,
      revision: 1,
      kind: "meeting.updated",
      payload: {},
    }]);
    expect(client.list).toHaveBeenCalledTimes(2);

    pendingList.resolve({ data: [first] });
    await vi.waitFor(() => expect(client.list).toHaveBeenCalledTimes(3));
    trailingList.resolve({ data: [second] });
    await refresh;

    expect(store.getState().meeting.list).toEqual([second]);
  });

  it("coalesces a short burst of applied meeting updates into one authority refresh", async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn().mockResolvedValue({ data: [first] });
      const { controller, client } = setup({ list });
      await controller.visit();
      const updated = (sequence: number) => ({
        serviceInstanceId: "runtime-1",
        sequence,
        revision: sequence,
        kind: "meeting.updated",
        payload: {},
      });

      controller.acceptAppliedEvents([updated(1)]);
      await vi.advanceTimersByTimeAsync(10);
      controller.acceptAppliedEvents([updated(2)]);
      await vi.advanceTimersByTimeAsync(10);
      controller.acceptAppliedEvents([updated(3)]);

      await vi.advanceTimersByTimeAsync(50);
      await Promise.resolve();

      expect(client.list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hard resets the account epoch and ignores stale reads", async () => {
    const pending = deferred<{ data: MeetingSummaryResource[] }>();
    const { controller, store } = setup({
      list: vi.fn().mockImplementation(() => pending.promise),
    });

    const load = controller.visit();
    controller.hardReset();
    pending.resolve({ data: [first] });
    await load;

    expect(store.getState().meeting).toEqual({
      archivedList: [],
      archivedLoading: false,
      archivedReadFailure: null,
      list: [],
      selectedId: null,
      selected: null,
      trash: false,
      query: "",
      loading: false,
      mutation: null,
      operationError: null,
      readFailure: null,
    });
  });

  it("reloads an already visited meeting list after a hard reset", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ data: [first] })
      .mockResolvedValueOnce({ data: [second] });
    const { controller, store } = setup({ list });

    await controller.visit();
    controller.hardReset();
    await controller.acceptUpdated();

    expect(list).toHaveBeenCalledTimes(2);
    expect(store.getState().meeting.list).toEqual([second]);
  });

  it("runs mutations with stable request prefixes and refreshes the selected resource", async () => {
    const updated = { ...detail(first), updatedAtMs: 4_000 };
    const { client, controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first] })
        .mockResolvedValueOnce({ data: [{ ...first, updatedAtMs: 4_000 }] }),
      detail: vi.fn().mockResolvedValue(detail(first)),
      generate: vi.fn().mockResolvedValue(updated),
    });
    await controller.visit();
    await controller.select(first.meetingId);
    store.setState({ activeThreadId: "ordinary-thread" });

    await controller.generate(first.meetingId, {
      outputs: ["detailed"],
      prompt: "",
      modelId: "gpt-5.4",
      reasoningEffort: "high",
    });

    expect(client.generate).toHaveBeenCalledWith(
      first.meetingId,
      {
        outputs: ["detailed"],
        prompt: "",
        modelId: "gpt-5.4",
        reasoningEffort: "high",
      },
      "request-meeting-generate",
    );
    expect(store.getState().meeting).toMatchObject({
      selected: updated,
      mutation: null,
      loading: false,
      readFailure: null,
    });
    expect(store.getState().activeThreadId).toBe("ordinary-thread");
  });

  it("forwards source and job controls through the shared mutation path", async () => {
    const updated = detail(first);
    const { client, controller } = setup({
      addSources: vi.fn().mockResolvedValue(updated),
      removeSource: vi.fn().mockResolvedValue(updated),
      rename: vi.fn().mockResolvedValue(updated),
      retryLiveSave: vi.fn().mockResolvedValue(updated),
      stopJob: vi.fn().mockResolvedValue(updated),
      replyJob: vi.fn().mockResolvedValue(updated),
      abandonJob: vi.fn().mockResolvedValue(updated),
    });

    await controller.addSources(first.meetingId, {
      sources: [{ path: "/tmp/agenda.pdf", originalName: "议程.pdf" }],
    });
    await controller.removeSource(first.meetingId, "f".repeat(32));
    await controller.rename(first.meetingId, "新版名称");
    await controller.retryLiveSave(first.meetingId);
    await controller.stopJob(first.meetingId, "e".repeat(32));
    await controller.replyJob(first.meetingId, "e".repeat(32), "继续工作");
    await controller.abandonJob(first.meetingId, "e".repeat(32));

    expect(client.addSources).toHaveBeenCalledWith(
      first.meetingId,
      { sources: [{ path: "/tmp/agenda.pdf", originalName: "议程.pdf" }] },
      "request-meeting-sources-add",
    );
    expect(client.removeSource).toHaveBeenCalledWith(
      first.meetingId,
      "f".repeat(32),
      "request-meeting-source-remove",
    );
    expect(client.rename).toHaveBeenCalledWith(
      first.meetingId,
      { title: "新版名称" },
      "request-meeting-rename",
    );
    expect(client.retryLiveSave).toHaveBeenCalledWith(
      first.meetingId,
      "request-meeting-live-retry-save",
    );
    expect(client.stopJob).toHaveBeenCalledWith(
      first.meetingId,
      "e".repeat(32),
      "request-meeting-stop",
    );
    expect(client.replyJob).toHaveBeenCalledWith(
      first.meetingId,
      "e".repeat(32),
      "继续工作",
      "request-meeting-reply",
    );
    expect(client.abandonJob).toHaveBeenCalledWith(
      first.meetingId,
      "e".repeat(32),
      "request-meeting-abandon",
    );
  });

  it("refreshes the exact recoverable live state after stop fails", async () => {
    const liveSummary = {
      ...first,
      kind: "offlineLive" as const,
      lifecycle: "active" as const,
    };
    const interruptedSummary = {
      ...liveSummary,
      lifecycle: "interrupted" as const,
    };
    const interrupted = {
      ...detail(interruptedSummary),
      live: {
        errorCode: "live_recording_archive_failed",
        retryable: true,
        state: "interrupted" as const,
        draftTranscriptState: "pending" as const,
        draftTranscriptError: null,
      },
    };
    const { controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [liveSummary] })
        .mockResolvedValueOnce({ data: [interruptedSummary] }),
      detail: vi.fn()
        .mockResolvedValueOnce(detail(liveSummary))
        .mockResolvedValueOnce(interrupted),
      stopLive: vi.fn().mockRejectedValue(new Error("archive failed")),
    });
    await controller.visit();
    await controller.select(liveSummary.meetingId);

    await expect(controller.stopLive(liveSummary.meetingId)).rejects.toThrow("archive failed");

    expect(store.getState().meeting).toMatchObject({
      list: [interruptedSummary],
      selected: interrupted,
      mutation: null,
      operationError: {
        name: "meeting-live-stop",
        failure: { code: "meeting_operation_failed" },
      },
    });
  });

  it("keeps loaded detail when stop is unconfirmed and stores an operation error", async () => {
    const loaded = detail(first);
    const { controller, store } = setup({
      list: vi.fn().mockResolvedValue({ data: [first] }),
      detail: vi.fn().mockResolvedValue(loaded),
      stopJob: vi.fn().mockRejectedValue(
        new LocalApiError(409, {
          code: "meeting_stop_unconfirmed",
          message: "Meeting stop has not been confirmed yet.",
          diagnostic: {
            source: "local-core",
            rawCode: "CORE_STOP_PENDING",
            rawMessage: "stop rejected by durable job owner",
            rawAction: null,
          },
        }),
      ),
    });
    await controller.visit();
    await controller.select(first.meetingId);

    await expect(
      controller.stopJob(first.meetingId, "e".repeat(32)),
    ).rejects.toThrow();

    expect(store.getState().meeting).toMatchObject({
      selected: loaded,
      readFailure: null,
      mutation: null,
      operationError: {
        name: "meeting-stop",
        failure: expect.objectContaining({
          code: "meeting_stop_unconfirmed",
          message: "Meeting stop has not been confirmed yet.",
          diagnostic: expect.objectContaining({
            source: "local-core",
            rawCode: "CORE_STOP_PENDING",
            rawMessage: "stop rejected by durable job owner",
          }),
        }),
      },
    });
  });

  it("keeps abandon-unconfirmed until an authoritative update arrives", async () => {
    const running = {
      ...detail(first),
      activeJob: {
        createdAtMs: 1,
        errorCode: null,
        jobId: "e".repeat(32),
        kind: "initialMinutes" as const,
        modelId: "gpt-5.4",
        reasoningEffort: "high" as const,
        stage: "minutes" as const,
        state: "running" as const,
        threadId: "thread-meeting",
        turnIds: ["turn-1"],
        updatedAtMs: 2,
      },
    };
    const completed = {
      ...running,
      updatedAtMs: 5_000,
      activeJob: {
        ...running.activeJob,
        state: "completed" as const,
        updatedAtMs: 5_000,
      },
    };
    const { client, controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first] })
        .mockResolvedValueOnce({ data: [{ ...first, updatedAtMs: 5_000 }] }),
      detail: vi.fn()
        .mockResolvedValueOnce(running)
        .mockResolvedValueOnce(completed),
      abandonJob: vi.fn().mockRejectedValue(
        new LocalApiError(409, {
          code: "meeting_abandon_unconfirmed",
          message: "Meeting abandon has not been confirmed yet.",
        }),
      ),
    });
    await controller.visit();
    await controller.select(first.meetingId);

    await expect(
      controller.abandonJob(first.meetingId, running.activeJob.jobId),
    ).rejects.toThrow();
    expect(store.getState().meeting).toMatchObject({
      selected: running,
      operationError: {
        name: "meeting-abandon",
        failure: expect.objectContaining({ code: "meeting_abandon_unconfirmed" }),
      },
    });

    controller.acceptAppliedEvents([{
      serviceInstanceId: "runtime-1",
      sequence: 1,
      revision: 1,
      kind: "meeting.updated",
      payload: {},
    }]);

    await vi.waitFor(() => {
      expect(client.detail).toHaveBeenCalledTimes(2);
      expect(store.getState().meeting).toMatchObject({
        selected: completed,
        operationError: null,
      });
    });
  });

  it("clears a stale operation error after an authoritative meeting update", async () => {
    const refreshed = { ...detail(first), updatedAtMs: 5_000 };
    const { client, controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first] })
        .mockResolvedValueOnce({ data: [{ ...first, updatedAtMs: 5_000 }] }),
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockResolvedValueOnce(refreshed),
    });
    await controller.visit();
    await controller.select(first.meetingId);
    store.setState((state) => ({
      meeting: {
        ...state.meeting,
        operationError: {
          name: "meeting-stop",
          failure: diagnosticFailure("meeting_stop_unconfirmed"),
        },
      },
    }));

    controller.acceptAppliedEvents([{
      serviceInstanceId: "runtime-1",
      sequence: 1,
      revision: 1,
      kind: "meeting.updated",
      payload: {},
    }]);

    await vi.waitFor(() => {
      expect(client.detail).toHaveBeenCalledTimes(2);
      expect(store.getState().meeting).toMatchObject({
        selected: refreshed,
        operationError: null,
      });
    });
  });

  it("does not let an older background read overwrite a newer mutation result", async () => {
    const pendingList = deferred<{ data: MeetingSummaryResource[] }>();
    const pendingDetail = deferred<MeetingDetailResource>();
    const renamedSummary = { ...first, title: "权威新名称", updatedAtMs: 5_000 };
    const renamed = detail(renamedSummary);
    const { controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first] })
        .mockImplementationOnce(() => pendingList.promise)
        .mockResolvedValueOnce({ data: [renamedSummary] }),
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockImplementationOnce(() => pendingDetail.promise),
      rename: vi.fn().mockResolvedValue(renamed),
    });
    await controller.visit();
    await controller.select(first.meetingId);

    const background = controller.acceptUpdated();
    const mutation = controller.rename(first.meetingId, renamed.title);
    await mutation;
    pendingList.resolve({ data: [first] });
    pendingDetail.resolve(detail(first));
    await background;

    expect(store.getState().meeting).toMatchObject({
      list: [renamedSummary],
      selected: renamed,
      operationError: null,
    });
  });

  it("does not let an older background read clear a newer mutation failure", async () => {
    const pendingList = deferred<{ data: MeetingSummaryResource[] }>();
    const pendingDetail = deferred<MeetingDetailResource>();
    const failure = diagnosticError("meeting_rename_failed", "rename RPC rejected");
    const { controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first] })
        .mockImplementationOnce(() => pendingList.promise),
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockImplementationOnce(() => pendingDetail.promise),
      rename: vi.fn().mockRejectedValue(failure),
    });
    await controller.visit();
    await controller.select(first.meetingId);

    const background = controller.acceptUpdated();
    await expect(controller.rename(first.meetingId, "失败的新名称")).rejects.toBe(failure);
    pendingList.resolve({ data: [first] });
    pendingDetail.resolve(detail(first));
    await background;

    expect(store.getState().meeting.operationError).toMatchObject({
      name: "meeting-rename",
      failure: { code: "meeting_rename_failed" },
    });
  });

  it("keeps an independent foreground detail read alive when a mutation fails", async () => {
    const pendingDetail = deferred<MeetingDetailResource>();
    const failure = diagnosticError("meeting_rename_failed", "rename RPC rejected");
    const { controller, store } = setup({
      list: vi.fn().mockResolvedValue({ data: [first] }),
      detail: vi.fn().mockImplementation(() => pendingDetail.promise),
      rename: vi.fn().mockRejectedValue(failure),
    });
    await controller.visit();

    const read = controller.select(first.meetingId);
    await expect(controller.rename(first.meetingId, "失败的新名称")).rejects.toBe(failure);
    pendingDetail.resolve(detail(first));
    await read;

    expect(store.getState().meeting).toMatchObject({
      selected: detail(first),
      loading: false,
      operationError: {
        name: "meeting-rename",
        failure: { code: "meeting_rename_failed" },
      },
    });
  });

  it("does not let a mutation list refresh overwrite a newer query result", async () => {
    const pendingMutationList = deferred<{ data: MeetingSummaryResource[] }>();
    const renamed = { ...detail(first), title: "权威新名称", updatedAtMs: 5_000 };
    const { client, controller, store } = setup({
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first] })
        .mockImplementationOnce(() => pendingMutationList.promise)
        .mockResolvedValueOnce({ data: [second] }),
      detail: vi.fn().mockResolvedValue(renamed),
      rename: vi.fn().mockResolvedValue(renamed),
    });
    await controller.visit();

    const mutation = controller.rename(first.meetingId, renamed.title);
    await vi.waitFor(() => expect(client.list).toHaveBeenCalledTimes(2));
    await controller.setQuery("第二次");
    pendingMutationList.resolve({ data: [first] });
    await mutation;

    expect(store.getState().meeting).toMatchObject({
      query: "第二次",
      list: [second],
    });
  });

  it("retains the prior mutation failure until a different mutation succeeds", async () => {
    const nextMutation = deferred<MeetingDetailResource>();
    const failure = diagnosticError("meeting_rename_failed", "rename RPC rejected");
    const { controller, store } = setup({
      rename: vi.fn().mockRejectedValue(failure),
      generate: vi.fn().mockImplementation(() => nextMutation.promise),
    });
    await expect(controller.rename(first.meetingId, "失败的新名称")).rejects.toBe(failure);

    const mutation = controller.generate(first.meetingId, {
      outputs: ["detailed"],
      prompt: "",
      modelId: "gpt-5.4",
      reasoningEffort: "high",
    });
    expect(store.getState().meeting.operationError).toMatchObject({
      name: "meeting-rename",
      failure: { code: "meeting_rename_failed" },
    });

    nextMutation.resolve(detail(first));
    await mutation;
    expect(store.getState().meeting.operationError).toBeNull();
  });

  it("retires an operation failure when selection moves to another meeting", async () => {
    const failure = diagnosticError("meeting_edit_failed", "meeting A edit rejected");
    const { controller, store } = setup({
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockResolvedValueOnce(detail(second)),
      editMinutes: vi.fn().mockRejectedValue(failure),
    });
    await controller.select(first.meetingId);
    await expect(controller.editMinutes(first.meetingId, "v1", {
      prompt: "failed edit",
      modelId: "gpt-5.4",
      reasoningEffort: "high",
    })).rejects.toBe(failure);
    expect(store.getState().meeting.operationError).toMatchObject({
      name: "meeting-edit",
      failure: { code: "meeting_edit_failed" },
    });

    const selectingB = controller.select(second.meetingId);
    expect(store.getState().meeting.operationError).toBeNull();
    await selectingB;
  });

  it("does not let a late mutation success reselect its old meeting", async () => {
    const pendingRename = deferred<MeetingDetailResource>();
    const { controller, store } = setup({
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockResolvedValueOnce(detail(second)),
      rename: vi.fn().mockImplementation(() => pendingRename.promise),
    });
    await controller.select(first.meetingId);
    const rename = controller.rename(first.meetingId, "A 的新名称");
    await controller.select(second.meetingId);

    pendingRename.resolve({ ...detail(first), title: "A 的新名称" });
    await rename;

    expect(store.getState().meeting).toMatchObject({
      selectedId: second.meetingId,
      selected: detail(second),
      mutation: null,
      operationError: null,
    });
  });

  it("reconciles the current list after an old meeting mutation succeeds late", async () => {
    const pendingRename = deferred<MeetingDetailResource>();
    const renamedA = { ...first, title: "A 的权威新名称" };
    const { client, controller, store } = setup({
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockResolvedValueOnce(detail(second)),
      list: vi.fn().mockResolvedValue({ data: [renamedA, second] }),
      rename: vi.fn().mockImplementation(() => pendingRename.promise),
    });
    await controller.select(first.meetingId);
    const rename = controller.rename(first.meetingId, renamedA.title);
    await controller.select(second.meetingId);

    pendingRename.resolve(detail(renamedA));
    await rename;

    expect(client.list).toHaveBeenCalledWith("", false);
    expect(store.getState().meeting).toMatchObject({
      list: [renamedA, second],
      selectedId: second.meetingId,
      selected: detail(second),
      mutation: null,
    });
  });

  it("reconciles both reverse-settled successful mutations without changing selection", async () => {
    const pendingA = deferred<MeetingDetailResource>();
    const pendingB = deferred<MeetingDetailResource>();
    const renamedA = { ...first, title: "A 新名称" };
    const renamedB = { ...second, title: "B 新名称" };
    const { client, controller, store } = setup({
      detail: vi.fn().mockResolvedValue(detail(second)),
      list: vi.fn()
        .mockResolvedValueOnce({ data: [first, renamedB] })
        .mockResolvedValueOnce({ data: [renamedA, renamedB] }),
      rename: vi.fn()
        .mockImplementationOnce(() => pendingA.promise)
        .mockImplementationOnce(() => pendingB.promise),
    });
    await controller.select(second.meetingId);
    const renameA = controller.rename(first.meetingId, renamedA.title);
    const renameB = controller.rename(second.meetingId, renamedB.title);

    pendingB.resolve(detail(renamedB));
    await renameB;
    pendingA.resolve(detail(renamedA));
    await renameA;

    expect(client.list).toHaveBeenCalledTimes(2);
    expect(store.getState().meeting).toMatchObject({
      list: [renamedA, renamedB],
      selectedId: second.meetingId,
      selected: detail(renamedB),
      mutation: null,
      operationError: null,
    });
  });

  it("does not let an older nonselected-row list refresh roll back a newer one", async () => {
    const third = summary("c", "第三次会议");
    const pendingA = deferred<MeetingDetailResource>();
    const pendingB = deferred<MeetingDetailResource>();
    const listA = deferred<{ data: MeetingSummaryResource[] }>();
    const listB = deferred<{ data: MeetingSummaryResource[] }>();
    const renamedA = { ...first, title: "A 新名称" };
    const renamedB = { ...second, title: "B 新名称" };
    const { client, controller, store } = setup({
      detail: vi.fn().mockResolvedValue(detail(third)),
      list: vi.fn()
        .mockImplementationOnce(() => listA.promise)
        .mockImplementationOnce(() => listB.promise),
      rename: vi.fn()
        .mockImplementationOnce(() => pendingA.promise)
        .mockImplementationOnce(() => pendingB.promise),
    });
    await controller.select(third.meetingId);
    const renameA = controller.rename(first.meetingId, renamedA.title);
    const renameB = controller.rename(second.meetingId, renamedB.title);

    pendingA.resolve(detail(renamedA));
    await vi.waitFor(() => expect(client.list).toHaveBeenCalledTimes(1));
    pendingB.resolve(detail(renamedB));
    await vi.waitFor(() => expect(client.list).toHaveBeenCalledTimes(2));
    listB.resolve({ data: [renamedA, renamedB, third] });
    await renameB;
    listA.resolve({ data: [renamedA, second, third] });
    await renameA;

    expect(store.getState().meeting).toMatchObject({
      list: [renamedA, renamedB, third],
      selectedId: third.meetingId,
      selected: detail(third),
      mutation: null,
      operationError: null,
    });
  });

  it("does not select a nonselected meeting after mutating its list row", async () => {
    const { controller, store } = setup({
      detail: vi.fn().mockResolvedValue(detail(second)),
      list: vi.fn().mockResolvedValue({ data: [first, second] }),
      rename: vi.fn().mockResolvedValue({ ...detail(first), title: "列表行 A" }),
    });
    await controller.select(second.meetingId);

    await controller.rename(first.meetingId, "列表行 A");

    expect(store.getState().meeting).toMatchObject({
      selectedId: second.meetingId,
      selected: detail(second),
      mutation: null,
    });
  });

  it("keeps a selected detail read alive when another list row mutates", async () => {
    const pendingSelected = deferred<MeetingDetailResource>();
    const { controller, store } = setup({
      detail: vi.fn().mockImplementation(() => pendingSelected.promise),
      list: vi.fn().mockResolvedValue({ data: [first, second] }),
      rename: vi.fn().mockResolvedValue({ ...detail(first), title: "列表行 A" }),
    });
    const selectingB = controller.select(second.meetingId);

    await controller.rename(first.meetingId, "列表行 A");
    expect(store.getState().meeting).toMatchObject({
      selectedId: second.meetingId,
      selected: null,
      loading: true,
    });
    pendingSelected.resolve(detail(second));
    await selectingB;

    expect(store.getState().meeting).toMatchObject({
      selectedId: second.meetingId,
      selected: detail(second),
      loading: false,
    });
  });

  it("does not let a later mutation list success clear the selected detail failure", async () => {
    const pendingSelected = deferred<MeetingDetailResource>();
    const pendingList = deferred<{ data: MeetingSummaryResource[] }>();
    const detailFailure = diagnosticError("meeting_detail_failed", "selected B detail rejected");
    const { client, controller, store } = setup({
      detail: vi.fn().mockImplementation(() => pendingSelected.promise),
      list: vi.fn().mockImplementation(() => pendingList.promise),
      rename: vi.fn().mockResolvedValue({ ...detail(first), title: "列表行 A" }),
    });
    const selectingB = controller.select(second.meetingId);
    const rename = controller.rename(first.meetingId, "列表行 A");
    await vi.waitFor(() => expect(client.list).toHaveBeenCalledOnce());
    pendingSelected.reject(detailFailure);
    await expect(selectingB).rejects.toBe(detailFailure);

    pendingList.resolve({ data: [first, second] });
    await rename;
    expect(store.getState().meeting.readFailure).toMatchObject({
      code: "meeting_detail_failed",
      diagnostic: expect.objectContaining({ rawMessage: "selected B detail rejected" }),
    });
  });

  it("lets a later selected detail failure replace an earlier list-refresh failure", async () => {
    const pendingSelected = deferred<MeetingDetailResource>();
    const listFailure = deferred<{ data: MeetingSummaryResource[] }>();
    const detailFailure = diagnosticError("meeting_detail_failed", "selected B detail rejected last");
    const { client, controller, store } = setup({
      detail: vi.fn().mockImplementation(() => pendingSelected.promise),
      list: vi.fn().mockImplementation(() => listFailure.promise),
      rename: vi.fn().mockResolvedValue({ ...detail(first), title: "列表行 A" }),
    });
    const selectingB = controller.select(second.meetingId);
    const rename = controller.rename(first.meetingId, "列表行 A");
    await vi.waitFor(() => expect(client.list).toHaveBeenCalledOnce());
    listFailure.reject(diagnosticError("meeting_list_refresh_failed", "list refresh rejected first"));
    await rename;
    expect(store.getState().meeting.readFailure).toMatchObject({
      code: "meeting_list_refresh_failed",
    });

    pendingSelected.reject(detailFailure);
    await expect(selectingB).rejects.toBe(detailFailure);
    expect(store.getState().meeting.readFailure).toMatchObject({
      code: "meeting_detail_failed",
      diagnostic: expect.objectContaining({ rawMessage: "selected B detail rejected last" }),
    });
  });

  it("does not clear a detail failure that predates the mutation list refresh", async () => {
    const pendingSelected = deferred<MeetingDetailResource>();
    const pendingRename = deferred<MeetingDetailResource>();
    const detailFailure = diagnosticError("meeting_detail_failed", "selected B failed before refresh");
    const { controller, store } = setup({
      detail: vi.fn().mockImplementation(() => pendingSelected.promise),
      list: vi.fn().mockResolvedValue({ data: [first, second] }),
      rename: vi.fn().mockImplementation(() => pendingRename.promise),
    });
    const selectingB = controller.select(second.meetingId);
    const rename = controller.rename(first.meetingId, "列表行 A");
    pendingSelected.reject(detailFailure);
    await expect(selectingB).rejects.toBe(detailFailure);

    pendingRename.resolve({ ...detail(first), title: "列表行 A" });
    await rename;
    expect(store.getState().meeting.readFailure).toMatchObject({
      code: "meeting_detail_failed",
      diagnostic: expect.objectContaining({ rawMessage: "selected B failed before refresh" }),
    });
  });

  it("does not show a late mutation failure on the newly selected meeting", async () => {
    const pendingRename = deferred<MeetingDetailResource>();
    const failure = diagnosticError("meeting_rename_failed", "meeting A late rejection");
    const { controller, store } = setup({
      detail: vi.fn()
        .mockResolvedValueOnce(detail(first))
        .mockResolvedValueOnce(detail(second)),
      rename: vi.fn().mockImplementation(() => pendingRename.promise),
    });
    await controller.select(first.meetingId);
    const rename = controller.rename(first.meetingId, "A 的新名称");
    await controller.select(second.meetingId);

    pendingRename.reject(failure);
    await expect(rename).rejects.toBe(failure);
    expect(store.getState().meeting).toMatchObject({
      selectedId: second.meetingId,
      selected: detail(second),
      mutation: null,
      operationError: null,
    });
  });

  it("retains the complete read failure without clearing an independent mutation failure", async () => {
    const readError = diagnosticError("meeting_list_failed", "list RPC rejected");
    const mutationFailure = diagnosticFailure("meeting_rename_failed");
    const { controller, store } = setup({
      list: vi.fn().mockRejectedValue(readError),
    });
    store.setState((state) => ({
      meeting: {
        ...state.meeting,
        operationError: { name: "meeting-rename", failure: mutationFailure },
      },
    }));

    await expect(controller.visit()).rejects.toBe(readError);

    expect(store.getState().meeting).toMatchObject({
      loading: false,
      operationError: { name: "meeting-rename", failure: mutationFailure },
      readFailure: {
        code: "meeting_list_failed",
        message: "Meeting operation was rejected.",
        action: "Retry the meeting operation.",
        diagnostic: {
          source: "local-core",
          rawCode: "CORE_MEETING_FAILURE",
          rawMessage: "list RPC rejected",
          rawAction: "retry after the worker reconnects",
        },
      },
    });
  });

  it("presents meeting-unavailable recovery copy without losing local state or diagnostics", async () => {
    const unavailable = new LocalApiError(503, {
      code: "meeting_unavailable",
      message: "Meeting is unavailable.",
      action: "Restart Cata and retry.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "MEETING_PORT_UNAVAILABLE",
        rawMessage: "meeting port was not attached",
        rawAction: "restart the desktop host",
      },
    });
    const { controller, store } = setup({
      list: vi.fn().mockRejectedValue(unavailable),
    });
    store.setState((state) => ({
      meeting: { ...state.meeting, list: [first] },
    }));

    await expect(controller.visit()).rejects.toBe(unavailable);

    expect(store.getState().meeting).toMatchObject({
      list: [first],
      loading: false,
      readFailure: {
        status: 503,
        code: "meeting_unavailable",
        message: "会议功能暂时不可用。",
        action: "请重启 Cata 后重试。",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "MEETING_PORT_UNAVAILABLE",
          rawMessage: "meeting port was not attached",
          rawAction: "restart the desktop host",
        },
      },
    });
  });

  it("retains a complete mutation failure without clearing an independent read failure", async () => {
    const mutationError = diagnosticError("meeting_import_failed", "import worker rejected");
    const readFailure = diagnosticFailure("meeting_list_failed");
    const { controller, store } = setup({
      import: vi.fn().mockRejectedValue(mutationError),
    });
    store.setState((state) => ({
      meeting: { ...state.meeting, readFailure },
    }));

    await expect(controller.import({
      sources: [{ originalName: "meeting.wav", path: "/safe/meeting.wav" }],
    })).rejects.toBe(mutationError);

    expect(store.getState().meeting).toMatchObject({
      mutation: null,
      readFailure,
      operationError: {
        name: "meeting-import",
        failure: {
          code: "meeting_import_failed",
          diagnostic: expect.objectContaining({
            rawMessage: "import worker rejected",
          }),
        },
      },
    });
  });
});

function setup(overrides: Record<string, unknown> = {}) {
  const client = {
    list: vi.fn().mockResolvedValue({ data: [] }),
    detail: vi.fn(),
    import: vi.fn(),
    confirmSources: vi.fn(),
    addSources: vi.fn(),
    removeSource: vi.fn(),
    rename: vi.fn(),
    startLive: vi.fn(),
    pauseLive: vi.fn(),
    resumeLive: vi.fn(),
    stopLive: vi.fn(),
    retryLiveSave: vi.fn(),
    generate: vi.fn(),
    continueJob: vi.fn(),
    stopJob: vi.fn(),
    replyJob: vi.fn(),
    abandonJob: vi.fn(),
    editMinutes: vi.fn(),
    trash: vi.fn(),
    restore: vi.fn(),
    permanentlyDelete: vi.fn(),
    ...overrides,
  } as unknown as MeetingClient;
  const store = createWorkbenchStore();
  const controller = new MeetingController(
    client,
    store,
    (prefix) => `request-${prefix}`,
  );
  return { client, controller, store };
}

function summary(seed: string, title: string): MeetingSummaryResource {
  return {
    meetingId: seed.repeat(32),
    title,
    kind: "imported",
    lifecycle: "ended",
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    endedAtMs: 1_900,
    sourceCount: 1,
    recordingCount: 1,
    activeJob: null,
    workflow: {
      primary: "readyToGenerate",
      errorCode: null,
      blocksNewLive: false,
      allowedActions: ["rename", "editSources", "generateMinutes", "trash"],
    },
  };
}

function detail(item: MeetingSummaryResource): MeetingDetailResource {
  return {
    meetingId: item.meetingId,
    title: item.title,
    kind: item.kind,
    lifecycle: item.lifecycle,
    createdAtMs: item.createdAtMs,
    updatedAtMs: item.updatedAtMs,
    sourcesConfirmed: true,
    sourcesFrozen: false,
    sources: [],
    segments: [],
    transcript: null,
    recordings: [],
    minuteVersions: [],
    activeJob: null,
    live: null,
    workflow: item.workflow,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });
  return { promise, reject, resolve };
}

function diagnosticError(code: string, rawMessage: string): LocalApiError {
  return new LocalApiError(409, {
    code,
    message: "Meeting operation was rejected.",
    action: "Retry the meeting operation.",
    diagnostic: {
      source: "local-core",
      rawCode: "CORE_MEETING_FAILURE",
      rawMessage,
      rawAction: "retry after the worker reconnects",
    },
  });
}

function diagnosticFailure(code: string) {
  return {
    status: null,
    code,
    message: "Retained meeting failure.",
    action: null,
    retryable: null,
    diagnostic: null,
  };
}
