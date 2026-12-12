import type {
  InteractionResponse,
  MeetingTranscriptionResource,
  PendingInteraction,
  ReasoningEffort,
  ThreadResource,
} from "../../../local-backend/contracts";
import type { ReadyModelSelection } from "../../../state/workbench-store";
import type { MeetingFeatureBinding } from "../binding";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import {
  isCaptureOrSaveStatus,
  needsWorkflowNotice,
} from "../meeting-workflow";
import { MeetingFiles } from "./MeetingFiles";
import { MeetingGenerationForm } from "./MeetingGenerationForm";
import { MeetingImportDialog } from "./MeetingImportDialog";
import { MeetingJobStartingStatus, MeetingJobStatus } from "./MeetingJobStatus";
import { MeetingJobTimeline } from "./MeetingJobTimeline";
import { MeetingList } from "./MeetingList";
import { MeetingPreview } from "./MeetingPreview";
import { MeetingSummary } from "./MeetingSummary";
import { MeetingTrash } from "./MeetingTrash";
import { MeetingWorkflowNotice } from "./MeetingWorkflowNotice";
import { MinuteEditDrawer } from "./MinuteEditDrawer";
import { SourceOrderDialog } from "./SourceOrderDialog";
import { MeetingTranscriptionProgress } from "../MeetingTranscriptionProgress";
import "./meeting-minutes.css";
import "./meeting-files.css";
import { recordFailureHandler } from "../../../platform/error-diagnostics";
import { useMeetingMinutesPresenter } from "./useMeetingMinutesPresenter";

export function MeetingMinutesPage({
  active,
  binding,
  interactions,
  meetingTranscription,
  models,
  onModelChange,
  onGoToLive,
  onOpenProviderSettings,
  onRespond,
  selectedModelId,
  showReasoning,
  threads,
}: {
  active: boolean;
  binding: MeetingFeatureBinding;
  interactions: PendingInteraction[];
  meetingTranscription: MeetingTranscriptionResource;
  models: ReadyModelSelection[];
  onModelChange(
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | unknown;
  onGoToLive(): void;
  onOpenProviderSettings(): void;
  onRespond(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void>;
  selectedModelId: string | null;
  showReasoning: boolean;
  threads: Record<string, ThreadResource>;
}) {
  const {
    state, actions, selected,
    importOpen, setImportOpen, orderingDetail, setOrderingDetail,
    preview, setPreview, editOpen, setEditOpen, editButtonRef, editVersion,
    editSubmittingMeetingId, fileFailure, fileExportBusy, trashFailure,
    supplementMeetingId, setSupplementMeetingId,
    jobOperationFailure, pageOperationFailure, generationOperationFailure,
    canGenerate, activeJob, generatedKinds, hasFormalFiles,
    generate, exportFile, closeEditDrawer, closeTrash, deleteMeeting,
    restoreMeeting, selectArchivedMeeting, moveToTrash, editMinutes,
  } = useMeetingMinutesPresenter({ active, binding });
  const formalFiles = selected && hasFormalFiles ? (
    <MeetingFiles
      exportBusy={fileExportBusy}
      meeting={selected}
      onExport={exportFile}
      onPreview={(file, versionId) => setPreview({
        file,
        meetingId: selected.meetingId,
        ...(versionId ? { versionId } : {}),
      })}
    />
  ) : null;

  if (state.trash) {
    return (
      <MeetingTrash
        loading={state.loading}
        meetings={state.list}
        mutation={state.mutation}
        operationError={state.operationError}
        onBack={closeTrash}
        onDelete={deleteMeeting}
        onRestore={restoreMeeting}
        onSelect={selectArchivedMeeting}
        readFailure={active ? state.readFailure : null}
        selected={selected}
        selectedId={state.selectedId}
      />
    );
  }

  return (
    <div className="meeting-minutes-page">
      <MeetingList
        loading={state.loading}
        meetings={state.list}
        onImport={() => setImportOpen(true)}
        onMoveToTrash={moveToTrash}
        onQueryChange={(query) => void actions.setQuery(query).catch(recordFailureHandler("meeting.search"))}
        onRename={(meetingId, title) => actions.rename(meetingId, title)}
        onSelect={(meetingId) => void actions.select(meetingId).catch(recordFailureHandler("meeting.select"))}
        query={state.query}
        selectedId={state.selectedId}
      />
      <main className={`meeting-detail-pane${preview ? " is-preview" : ""}`}>
        {trashFailure ? (
          <ErrorNotice compact context="会议归档失败" failure={trashFailure} />
        ) : active && state.readFailure ? (
          <ErrorNotice compact context="会议数据载入失败" failure={state.readFailure} />
        ) : null}
        {fileFailure ? <ErrorNotice compact context="会议文件下载失败" failure={fileFailure} /> : null}
        {pageOperationFailure ? (
          <ErrorNotice compact context="会议操作失败" failure={pageOperationFailure} />
        ) : null}
        {generationOperationFailure && ((selected?.minuteVersions.length ?? 0) > 0
          && supplementMeetingId !== selected?.meetingId) ? (
          <ErrorNotice
            compact
            context="会议纪要生成失败"
            failure={generationOperationFailure}
          />
        ) : null}
        {preview ? (
          <>
            <MeetingPreview
              editButtonRef={editButtonRef}
              file={preview.file}
              onBack={() => {
                setPreview(null);
                setEditOpen(false);
              }}
              onEdit={() => {
                if (preview.versionId) setEditOpen(true);
              }}
              onExport={() => exportFile(preview.file)}
            />
            {editOpen && editVersion ? (
              <MinuteEditDrawer
                file={editVersion}
                modelId={selectedModelId}
                models={models}
                onCancel={closeEditDrawer}
                onModelChange={onModelChange}
                onOpenProviderSettings={onOpenProviderSettings}
                onSubmit={editMinutes}
              />
            ) : null}
          </>
        ) : !state.selectedId ? (
          <div className="meeting-detail-empty">
            <strong>选择一场会议</strong>
            <span>查看资料状态并生成会议纪要。</span>
          </div>
        ) : !selected ? (
          <div className="meeting-detail-empty" role="status">正在载入会议…</div>
        ) : (
          <>
            <MeetingSummary meeting={selected} />
            {needsWorkflowNotice(selected.workflow) ? (
              <MeetingWorkflowNotice
                onGoToLive={onGoToLive}
                onRetrySave={() => actions.retryLiveSave(selected.meetingId)}
                retrying={state.mutation === "meeting-live-retry-save"}
                workflow={selected.workflow}
              />
            ) : null}
            <section aria-label="会议文件与生成状态" className="meeting-files-area">
              {isCaptureOrSaveStatus(selected.workflow.primary) ? null
                : selected.workflow.primary === "needsSourceConfirmation" ? (
                <div className="meeting-source-confirmation">
                  <div>
                    <strong>先确认资料顺序</strong>
                    <span>需要确认哪些文件属于同一段会议，以及会议发生的先后顺序。</span>
                  </div>
                  <button
                    className="primary-button"
                    onClick={() => setOrderingDetail(selected)}
                    type="button"
                  >
                    确认资料顺序
                  </button>
                </div>
              ) : editSubmittingMeetingId === selected.meetingId ? (
                <>
                  <MeetingJobStartingStatus />
                  {formalFiles}
                </>
              ) : activeJob && activeJob.state !== "completed" ? (
                <>
                  <MeetingJobStatus
                    allowedActions={selected.workflow.allowedActions}
                    continuing={state.mutation === "meeting-continue"}
                    job={activeJob}
                    mutating={state.mutation !== null}
                    operationFailure={jobOperationFailure}
                    onAbandon={() => actions.abandonJob(selected.meetingId, activeJob.jobId)}
                    onContinue={() => actions.continueJob(selected.meetingId, activeJob.jobId)}
                    onReply={(response) => (
                      actions.replyJob(selected.meetingId, activeJob.jobId, response)
                    )}
                    onStop={() => actions.stopJob(selected.meetingId, activeJob.jobId)}
                    stopping={state.mutation === "meeting-stop"}
                  />
                  {activeJob.stage === "highQualityTranscript"
                    && meetingTranscription.source === "audioUpload" ? (
                      <MeetingTranscriptionProgress
                        progress={meetingTranscription.progress}
                        title="高质量逐字稿生成进度"
                      />
                    ) : activeJob.threadId && activeJob.turnIds.length > 0 ? (
                      <MeetingJobTimeline
                        interactions={interactions}
                        job={activeJob}
                        onRespond={onRespond}
                        showReasoning={showReasoning}
                        thread={threads[activeJob.threadId]}
                      />
                    ) : null}
                  {formalFiles}
                </>
              ) : selected.minuteVersions.length === 0 ? (
                <div className="meeting-generation-stack">
                  {!selected.sourcesFrozen ? (
                    <button
                      className="secondary-button compact meeting-edit-sources"
                      onClick={() => setOrderingDetail(selected)}
                      type="button"
                    >
                      编辑会议资料
                    </button>
                  ) : null}
                  <MeetingGenerationForm
                    canGenerate={canGenerate}
                    key={selected.meetingId}
                    modelId={selectedModelId}
                    models={models}
                    onGenerate={generate}
                    onModelChange={onModelChange}
                    onOpenProviderSettings={onOpenProviderSettings}
                  />
                </div>
              ) : supplementMeetingId === selected.meetingId ? (
                <MeetingGenerationForm
                  canGenerate={canGenerate}
                  key={selected.meetingId}
                  generatedKinds={generatedKinds}
                  modelId={selectedModelId}
                  models={models}
                  onCancel={() => setSupplementMeetingId(null)}
                  onGenerate={generate}
                  onModelChange={onModelChange}
                  onOpenProviderSettings={onOpenProviderSettings}
                />
              ) : (
                <MeetingFiles
                  canGenerateMissing={canGenerate}
                  exportBusy={fileExportBusy}
                  meeting={selected}
                  onExport={exportFile}
                  onGenerateMissing={() => setSupplementMeetingId(selected.meetingId)}
                  onPreview={(file, versionId) => setPreview({
                    file,
                    meetingId: selected.meetingId,
                    ...(versionId ? { versionId } : {}),
                  })}
                />
              )}
            </section>
          </>
        )}
      </main>
      {importOpen ? (
        <MeetingImportDialog
          onCancel={() => setImportOpen(false)}
          onImport={(request) => actions.import(request)}
          onImported={(detail) => {
            setImportOpen(false);
            setOrderingDetail(detail.sourcesConfirmed ? null : detail);
          }}
        />
      ) : null}
      {orderingDetail ? (
        <SourceOrderDialog
          detail={orderingDetail}
          onAddSources={(request) => actions.addSources(orderingDetail.meetingId, request)}
          onCancel={() => setOrderingDetail(null)}
          onConfirm={(request) => actions.confirmSources(orderingDetail.meetingId, request)}
          onConfirmed={() => setOrderingDetail(null)}
          onDetailChange={setOrderingDetail}
          onRemoveSource={(sourceId) => (
            actions.removeSource(orderingDetail.meetingId, sourceId)
          )}
        />
      ) : null}
    </div>
  );
}
