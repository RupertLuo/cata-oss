// Boundary: meeting-minutes interaction projection; persisted workflow and jobs remain backend-owned.

import { useEffect, useRef, useState } from "react";

import type {
  MeetingDetailResource,
  MeetingEditRequest,
  MeetingFileResource,
  MeetingGenerateRequest,
  MeetingJobResource,
} from "../../../local-backend/meeting";
import {
  toAppFailure,
  type AppFailure,
} from "../../../local-backend/app-failure";
import { localizedCommandFailure } from "../../../presentation/customer-error";
import { exportMeetingFile } from "../../../platform/meeting-file-export";
import {
  recordFailure,
  recordFailureHandler,
} from "../../../platform/error-diagnostics";
import type { MeetingFeatureBinding } from "../binding";

export function useMeetingMinutesPresenter({
  active,
  binding,
}: {
  active: boolean;
  binding: MeetingFeatureBinding;
}) {
  const [importOpen, setImportOpen] = useState(false);
  const [orderingDetail, setOrderingDetail] =
    useState<MeetingDetailResource | null>(null);
  const [preview, setPreview] = useState<{
    file: MeetingFileResource;
    meetingId: string;
    versionId?: string;
  } | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const [editSubmittingMeetingId, setEditSubmittingMeetingId] = useState<
    string | null
  >(null);
  const [fileFailure, setFileFailure] = useState<AppFailure | null>(null);
  const [fileExportBusy, setFileExportBusy] = useState(false);
  const fileExportInFlight = useRef(false);
  const fileOperationGeneration = useRef(0);
  const [trashFailure, setTrashFailure] = useState<AppFailure | null>(null);
  const trashOperationGeneration = useRef(0);
  const [supplementMeetingId, setSupplementMeetingId] = useState<string | null>(
    null,
  );
  const [acceptedJob, setAcceptedJob] = useState<{
    job: MeetingJobResource;
    meetingId: string;
    observed: boolean;
  } | null>(null);
  const jobOperationGeneration = useRef(0);
  const { state, actions } = binding;
  const selected = state.selected;
  const selectedIdRef = useRef(state.selectedId);
  selectedIdRef.current = state.selectedId;
  const jobOperationFailure =
    state.operationError && isJobOperation(state.operationError.name)
      ? state.operationError.failure
      : null;
  const pageOperationFailure =
    state.operationError && isPageOperation(state.operationError.name)
      ? state.operationError.failure
      : null;
  const generationOperationFailure =
    state.operationError?.name === "meeting-generate"
      ? localizedCommandFailure(state.operationError.failure)
      : null;
  const canGenerate =
    selected?.workflow.allowedActions.includes("generateMinutes") === true &&
    generationOperationFailure?.code !== "points_exhausted";
  useEffect(() => {
    if (active && !state.trash && !state.selectedId && state.list.length > 0) {
      void actions
        .select(state.list[0].meetingId)
        .catch(recordFailureHandler("meeting.select.initial"));
    }
  }, [actions, active, state.list, state.selectedId, state.trash]);
  useEffect(() => {
    if (!acceptedJob) return;
    if (!selected || selected.meetingId !== acceptedJob.meetingId) {
      setAcceptedJob(null);
      return;
    }
    if (selected.activeJob?.jobId === acceptedJob.job.jobId) {
      if (selected.activeJob.state === "completed") {
        setAcceptedJob(null);
        setSupplementMeetingId(null);
      } else if (!acceptedJob.observed) {
        setAcceptedJob({
          ...acceptedJob,
          job: selected.activeJob,
          observed: true,
        });
      }
    } else if (acceptedJob.observed) {
      setAcceptedJob(null);
      setSupplementMeetingId(null);
    }
  }, [acceptedJob, selected]);
  useEffect(() => {
    if (!active) {
      setPreview(null);
      setEditOpen(false);
      setSupplementMeetingId(null);
    }
  }, [active]);
  useEffect(() => {
    if (!preview) return;
    if (
      selected?.meetingId !== preview.meetingId ||
      !previewStillExists(preview, selected)
    ) {
      setPreview(null);
      setEditOpen(false);
    }
  }, [preview, selected]);
  useEffect(() => {
    if (supplementMeetingId && supplementMeetingId !== selected?.meetingId) {
      setSupplementMeetingId(null);
    }
  }, [selected?.meetingId, supplementMeetingId]);
  useEffect(() => {
    ++fileOperationGeneration.current;
    ++trashOperationGeneration.current;
    ++jobOperationGeneration.current;
    setFileFailure(null);
    setTrashFailure(null);
    setEditSubmittingMeetingId(null);
  }, [state.selectedId]);

  const selectedRunningJob =
    selected?.activeJob?.state !== "completed"
      ? (selected?.activeJob ?? null)
      : null;
  const activeJob =
    selectedRunningJob ??
    (acceptedJob && selected?.meetingId === acceptedJob.meetingId
      ? acceptedJob.job
      : null) ??
    selected?.activeJob ??
    null;
  const generate = async (request: MeetingGenerateRequest) => {
    if (!selected) return;
    const meetingId = selected.meetingId;
    const generation = ++jobOperationGeneration.current;
    const result = await actions.generate(meetingId, request);
    if (
      result.activeJob &&
      jobOperationGeneration.current === generation &&
      selectedIdRef.current === meetingId
    ) {
      setAcceptedJob({
        job: result.activeJob,
        meetingId,
        observed: false,
      });
    }
  };
  const exportFile = (file: MeetingFileResource) => {
    if (fileExportInFlight.current) return;
    fileExportInFlight.current = true;
    setFileExportBusy(true);
    const generation = ++fileOperationGeneration.current;
    setFileFailure(null);
    void exportMeetingFile(file)
      .catch((error) => {
        recordFailure("meeting.file.export", error);
        if (fileOperationGeneration.current === generation)
          setFileFailure(
            toAppFailure(error, {
              status: null,
              code: "meeting_file_export_failed",
              message: "会议文件下载失败。",
              action: "请稍后重试。",
              retryable: null,
              diagnostic: null,
            }),
          );
      })
      .finally(() => {
        fileExportInFlight.current = false;
        setFileExportBusy(false);
      });
  };
  const editVersion = preview?.versionId
    ? (selected?.minuteVersions.find(
        (version) => version.versionId === preview.versionId,
      ) ?? null)
    : null;
  const generatedKinds = selected
    ? [...new Set(selected.minuteVersions.map((version) => version.minuteKind))]
    : [];
  const hasFormalFiles = Boolean(
    selected &&
    (selected.recordings.length > 0 ||
      selected.transcript ||
      selected.minuteVersions.length > 0),
  );
  const closeEditDrawer = () => {
    setEditOpen(false);
    editButtonRef.current?.focus();
  };

  const closeTrash = () => {
    ++trashOperationGeneration.current;
    void actions
      .setTrash(false)
      .catch(recordFailureHandler("meeting.trash.close"));
  };
  const deleteMeeting = async (meetingId: string) => {
    const generation = ++trashOperationGeneration.current;
    await actions.permanentlyDelete(meetingId);
    if (
      trashOperationGeneration.current !== generation ||
      selectedIdRef.current !== meetingId
    )
      return;
    actions.clearSelection();
    await actions.setTrash(true);
  };
  const restoreMeeting = async (meetingId: string) => {
    const generation = ++trashOperationGeneration.current;
    await actions.restore(meetingId);
    if (
      trashOperationGeneration.current !== generation ||
      selectedIdRef.current !== meetingId
    )
      return;
    await actions.setTrash(false);
    if (trashOperationGeneration.current !== generation) return;
    await actions.select(meetingId);
  };
  const selectArchivedMeeting = (meetingId: string) => {
    ++trashOperationGeneration.current;
    return actions.select(meetingId);
  };
  const moveToTrash = async (meetingId: string) => {
    const generation = ++trashOperationGeneration.current;
    setTrashFailure(null);
    try {
      await actions.trash(meetingId);
      if (
        trashOperationGeneration.current === generation &&
        selectedIdRef.current === meetingId
      )
        actions.clearSelection();
    } catch (error) {
      const failure = toAppFailure(error, {
        status: null,
        code: "meeting_archive_failed",
        message: "未能归档会议，请重试。",
        action: null,
        retryable: null,
        diagnostic: null,
      });
      if (trashOperationGeneration.current === generation)
        setTrashFailure(
          failure.code === "meeting_conflict"
            ? {
                ...failure,
                message: "会议仍有未完成任务，请先放弃任务后再归档。",
                action: null,
              }
            : failure,
        );
      throw error;
    }
  };
  const editMinutes = (request: MeetingEditRequest) => {
    if (!selected || !preview?.versionId) return;
    const meetingId = selected.meetingId;
    const versionId = preview.versionId;
    const generation = ++jobOperationGeneration.current;
    setEditSubmittingMeetingId(meetingId);
    setEditOpen(false);
    setPreview(null);
    return actions
      .editMinutes(meetingId, versionId, request)
      .then((result) => {
        if (
          result.activeJob &&
          jobOperationGeneration.current === generation &&
          selectedIdRef.current === meetingId
        ) {
          setAcceptedJob({ job: result.activeJob, meetingId, observed: false });
        }
      })
      .finally(() => {
        if (jobOperationGeneration.current === generation) {
          setEditSubmittingMeetingId(null);
        }
      });
  };

  return {
    state,
    actions,
    selected,
    importOpen,
    setImportOpen,
    orderingDetail,
    setOrderingDetail,
    preview,
    setPreview,
    editOpen,
    setEditOpen,
    editButtonRef,
    editVersion,
    editSubmittingMeetingId,
    fileFailure,
    fileExportBusy,
    trashFailure,
    supplementMeetingId,
    setSupplementMeetingId,
    jobOperationFailure,
    pageOperationFailure,
    generationOperationFailure,
    canGenerate,
    activeJob,
    generatedKinds,
    hasFormalFiles,
    generate,
    exportFile,
    closeEditDrawer,
    closeTrash,
    deleteMeeting,
    restoreMeeting,
    selectArchivedMeeting,
    moveToTrash,
    editMinutes,
  };
}

function isJobOperation(name: string): boolean {
  return (
    name === "meeting-stop" ||
    name === "meeting-continue" ||
    name === "meeting-reply" ||
    name === "meeting-abandon"
  );
}

function isPageOperation(name: string): boolean {
  return name === "meeting-live-retry-save" || name === "meeting-edit";
}

function previewStillExists(
  preview: { file: MeetingFileResource; versionId?: string },
  meeting: MeetingDetailResource,
): boolean {
  if (preview.versionId) {
    return meeting.minuteVersions.some(
      (version) => version.versionId === preview.versionId,
    );
  }
  return meeting.transcript?.fileId === preview.file.fileId;
}
