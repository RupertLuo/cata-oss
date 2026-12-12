// Boundary: PPT Pro Renderer workflow coordinator; owns ephemeral intake state and calls only the
// typed Workbench Local Backend client callbacks provided by the shell.

import { ArrowLeft, FilePenLine, Presentation } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { LocalApiError } from "../../local-backend/local-api-error";
import type {
  PptProStartRequest,
  PptProModelOptions,
  PptProFile,
  PptProTemplate,
  PptProTemplateImportRequest,
} from "../../local-backend/ppt-pro/contracts";
import {
  importPptProFiles,
  pickPptProFiles,
  releasePptProFile,
} from "../../platform/ppt-pro-file-import";
import {
  recordBestEffortFailure,
  recordFailure,
} from "../../platform/error-diagnostics";
import { PptProIntakePage } from "./PptProIntakePage";
import {
  PptProRevisionPage,
  type PptProRevisionErrors,
} from "./PptProRevisionPage";
import {
  DEFAULT_PPT_PRO_DRAFT,
  toPptProStartRequest,
  validatePptProDraft,
  type PptProDraft,
  type PptProDraftErrors,
} from "./ppt-pro-model";
import { usePptProFileOwnership } from "./usePptProFileOwnership";
import {
  appendPptProReferences,
  importPptProReferenceDrop,
  selectSupportedPptProReferences,
} from "./reference-selection";
import { usePptProTemplatePolling } from "../delivery-templates/usePptProTemplatePolling";
import type { ReadyModelSelection } from "../../state/workbench-store";
import { PPT_PRO_FLASH_MODEL_ID, type PptProComposerModelSelection } from "./ppt-pro-model-options";
import "./ppt-pro.css";

export type PickedFile = PptProFile;

export function PptProFeature({
  available,
  models = [],
  unavailableReason,
  onImportTemplate,
  onImportReferences = importReferences,
  onLoadTemplatePreview,
  onListTemplates,
  onPickReferences = pickReferences,
  onPickSourcePptx = pickSourcePptx,
  onPickTemplate = pickTemplate,
  onRecompileTemplate,
  onRenameTemplate,
  onRemoveTemplate,
  onReleaseFile = releasePptProFile,
  onStartConversation,
}: {
  available: boolean;
  models?: ReadyModelSelection[];
  unavailableReason?: string;
  onImportTemplate: (request: PptProTemplateImportRequest) => Promise<PptProTemplate>;
  onImportReferences?: (files: File[]) => Promise<PickedFile[]>;
  onListTemplates: () => Promise<PptProTemplate[]>;
  onLoadTemplatePreview?: (templateId: string) => Promise<Blob>;
  onPickReferences?: () => Promise<PickedFile[]>;
  onPickSourcePptx?: () => Promise<PickedFile | null>;
  onPickTemplate?: () => Promise<PickedFile | null>;
  onRecompileTemplate?: (templateId: string) => Promise<PptProTemplate>;
  onRenameTemplate?: (templateId: string, displayName: string) => Promise<PptProTemplate>;
  onRemoveTemplate: (templateId: string) => Promise<void>;
  onReleaseFile?: (fileId: string) => Promise<void>;
  onStartConversation: (request: PptProStartRequest, options?: PptProModelOptions) => Promise<unknown>;
}) {
  const [modelId, setModelId] = useState(PPT_PRO_FLASH_MODEL_ID);
  const [reasoningEffort, setReasoningEffort] = useState<"high" | "max">("high");
  const selectedModelId = models.some((model) => model.modelId === modelId)
    ? modelId : (models[0]?.modelId ?? PPT_PRO_FLASH_MODEL_ID);
  const modelOptions: PptProModelOptions = { model: selectedModelId, reasoningEffort };
  const [mode, setMode] = useState<"create" | "reviseExisting" | null>(null);
  const [draft, setDraft] = useState<PptProDraft>(() => freshDraft());
  const [revisionSource, setRevisionSource] = useState<PickedFile | null>(null);
  const [revisionReferences, setRevisionReferences] = useState<PickedFile[]>([]);
  const [revisionRequirements, setRevisionRequirements] = useState("");
  const [revisionErrors, setRevisionErrors] = useState<PptProRevisionErrors>({});
  const [templates, setTemplates] = useState<PptProTemplate[]>([]);
  const [errors, setErrors] = useState<PptProDraftErrors>({});
  const [loadError, setLoadError] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [uploadPending, setUploadPending] = useState(false);
  const [uploadPendingName, setUploadPendingName] = useState<string | null>(null);
  const [recompilePendingId, setRecompilePendingId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [createPreparing, setCreatePreparing] = useState(false);
  const [revisionPreparing, setRevisionPreparing] = useState(false);
  const fileOwnership = usePptProFileOwnership(onReleaseFile);
  const [revisionImports, setRevisionImports] = useState(0);
  const revisionImportGeneration = useRef(0);
  const revisionSourceGeneration = useRef(0);
  const revisionSourceRef = useRef(revisionSource);
  revisionSourceRef.current = revisionSource;
  useEffect(() => {
    setRevisionImports(0);
    return () => { revisionImportGeneration.current += 1; };
  }, [mode]);
  const loadRevisionFiles = async (load: () => Promise<PickedFile[]>) => {
    if (!available || revisionPreparing) return null;
    const generation = revisionImportGeneration.current;
    setRevisionImports((count) => count + 1);
    try {
      const selected = await load();
      fileOwnership.track(selected);
      if (generation !== revisionImportGeneration.current) {
        fileOwnership.release(selected.map((file) => file.id));
        return null;
      }
      return selected;
    } catch (error) {
      if (generation !== revisionImportGeneration.current) return null;
      throw error;
    } finally {
      if (generation === revisionImportGeneration.current) setRevisionImports((count) => count - 1);
    }
  };
  const acceptRevisionSource = (selected: PickedFile, generation: number) => {
    if (generation !== revisionSourceGeneration.current) {
      if (revisionSourceRef.current?.id !== selected.id) fileOwnership.release([selected.id]);
      return;
    }
    const previous = revisionSourceRef.current;
    if (previous && previous.id !== selected.id) fileOwnership.release([previous.id]);
    revisionSourceRef.current = selected;
    setRevisionSource(selected);
  };
  const revisionSubmissionPending = useRef(false);
  const templateUploadPending = useRef(false);
  const pendingTemplateSelectionId = useRef<string | null>(null);
  const templateMutationRevision = useRef(0);
  const hasCompilingTemplate = templates.some((template) => template.status === "compiling");
  const compilingSignature = templates
    .filter((template) => template.status === "compiling")
    .map((template) => template.id)
    .sort()
    .join("|");
  const importOwnedReferences = async (files: File[]) => {
    const selected = await onImportReferences(files);
    fileOwnership.track(selected);
    return selected;
  };
  const pickOwnedReferences = async () => {
    const selected = await onPickReferences();
    fileOwnership.track(selected);
    return selected;
  };

  useEffect(() => {
    if (mode !== "create") return;
    let current = true;
    const revision = templateMutationRevision.current;
    void onListTemplates()
      .then((loaded) => {
        if (current && templateMutationRevision.current === revision) {
          setTemplates(loaded);
          setLoadError(false);
        }
      })
      .catch((error) => {
        recordFailure("ppt-pro.templates.list", error);
        if (current) setLoadError(true);
      });
    return () => {
      current = false;
    };
  }, [mode, onListTemplates]);

  const selectReadyTemplate = useCallback((template: PptProTemplate) => {
    setDraft((draft) => ({
      ...draft,
      template: { type: "template", templateId: template.id },
    }));
  }, []);

  usePptProTemplatePolling({
    active: mode === "create" && hasCompilingTemplate,
    compilingSignature,
    listTemplates: onListTemplates,
    pendingSelectionId: pendingTemplateSelectionId,
    templateMutationRevision,
    onTemplateReady: selectReadyTemplate,
    setTemplates,
    setUploadError,
  });

  const uploadTemplate = async () => {
    if (templateUploadPending.current) return;
    templateUploadPending.current = true;
    setUploadError(null);
    setUploadPending(true);
    setUploadPendingName(null);
    let selected: PickedFile | null = null;
    try {
      try {
        selected = await onPickTemplate();
      } catch (error) {
        recordFailure("ppt-pro.template.pick", error);
        setUploadError("无法选择模板文件，请重试。");
        return;
      }
      if (!selected) return;
      if (!selected.name.toLowerCase().endsWith(".pptx")) {
        setUploadError("模板仅支持 PPTX 文件。");
        return;
      }
      const displayName = selected.name.replace(/\.pptx$/iu, "");
      setUploadPendingName(displayName);
      try {
        const imported = await onImportTemplate({
          fileId: selected.id,
          displayName,
        });
        templateMutationRevision.current += 1;
        setTemplates((current) => [
          ...current.filter((template) => template.id !== imported.id),
          imported,
        ]);
        if (imported.status === "ready") {
          setDraft((current) => ({
            ...current,
            template: { type: "template", templateId: imported.id },
          }));
        } else if (imported.status === "compiling") {
          pendingTemplateSelectionId.current = imported.id;
        }
      } catch (error) {
        recordFailure("ppt-pro.template.import", error);
        setUploadError(pptProInputError(
          error,
          "模板上传失败，请检查 PPTX 后重试。",
        ));
      }
    } finally {
      if (selected) {
        // error-policy: best-effort imported-template cleanup cannot replace the visible upload result
        void onReleaseFile(selected.id).catch((error) => {
          recordBestEffortFailure("ppt-pro.file.release", error);
        });
      }
      templateUploadPending.current = false;
      setUploadPendingName(null);
      setUploadPending(false);
    }
  };

  const removeTemplate = async (templateId: string) => {
    try {
      await onRemoveTemplate(templateId);
      templateMutationRevision.current += 1;
      setTemplates((current) => current.filter((template) => template.id !== templateId));
      setDraft((current) => (
        current.template.type === "template" && current.template.templateId === templateId
          ? { ...current, template: { type: "smartDesign", surface: "auto" } }
          : current
      ));
    } catch (error) {
      recordFailure("ppt-pro.template.remove", error);
      setUploadError("无法移除模板，请重试。");
    }
  };

  const renameTemplate = async (templateId: string, displayName: string) => {
    if (!onRenameTemplate) return;
    const renamed = await onRenameTemplate(templateId, displayName);
    templateMutationRevision.current += 1;
    setTemplates((current) => [
      ...current.filter((template) => template.id !== renamed.id),
      renamed,
    ]);
  };

  const recompileTemplate = async (templateId: string) => {
    if (!onRecompileTemplate || recompilePendingId) return;
    setUploadError(null);
    setRecompilePendingId(templateId);
    try {
      const compiled = await onRecompileTemplate(templateId);
      templateMutationRevision.current += 1;
      setTemplates((current) => [
        ...current.filter((template) => template.id !== compiled.id),
        compiled,
      ]);
      if (compiled.status === "ready") {
        setDraft((current) => ({
          ...current,
          template: { type: "template", templateId: compiled.id },
        }));
      } else if (compiled.status === "compiling") {
        pendingTemplateSelectionId.current = compiled.id;
        setDraft((current) => current.template.type === "template"
          && current.template.templateId === compiled.id
          ? { ...current, template: { type: "smartDesign", surface: "auto" } }
          : current);
      }
    } catch (error) {
      recordFailure("ppt-pro.template.recompile", error);
      setUploadError(pptProInputError(error, "模板重新解析失败，请检查原始 PPTX 后重试。"));
    } finally {
      setRecompilePendingId(null);
    }
  };

  const start = async (otherRequirements: string) => {
    setStartError(null);
    const submittedDraft = { ...draft, otherRequirements };
    const nextErrors = validatePptProDraft(
      submittedDraft,
      templates.map((template) => template.id),
    );
    setErrors(nextErrors);
    if (!available || Object.keys(nextErrors).length > 0) {
      throw new Error("ppt_pro_input_invalid");
    }
    setCreatePreparing(true);
    const submittedFiles = submittedDraft.referenceFiles;
    const submittedFileIds = submittedFiles.map((file) => file.id);
    fileOwnership.transfer(submittedFileIds);
    try {
      await onStartConversation(toPptProStartRequest(submittedDraft), modelOptions);
    } catch (error) {
      fileOwnership.track(submittedFiles);
      setStartError(pptProInputError(error, "未能开始制作，请检查上传资料后重试。"));
      throw error;
    } finally {
      setCreatePreparing(false);
    }
  };

  const pickRevisionSource = async () => {
    const generation = ++revisionSourceGeneration.current;
    setRevisionErrors((current) => ({ ...current, source: undefined, start: undefined }));
    let selected: PickedFile | null;
    try {
      const files = await loadRevisionFiles(async () => {
        const file = await onPickSourcePptx();
        return file ? [file] : [];
      });
      selected = files?.[0] ?? null;
    } catch (error) {
      recordFailure("ppt-pro.revision-source.pick", error);
      setRevisionErrors((current) => ({
        ...current,
        source: revisionSourceSelectionError(error),
      }));
      return;
    }
    if (!selected) return;
    if (!selected.name.toLowerCase().endsWith(".pptx")) {
      fileOwnership.release([selected.id]);
      setRevisionErrors((current) => ({ ...current, source: "原始文件仅支持 PPTX。" }));
      return;
    }
    acceptRevisionSource(selected, generation);
  };

  const dropRevisionSource = async (files: File[]) => {
    const generation = ++revisionSourceGeneration.current;
    setRevisionErrors((current) => ({ ...current, source: undefined, start: undefined }));
    const sourceFile = files.find((file) => file.name.toLowerCase().endsWith(".pptx"));
    if (!sourceFile) {
      setRevisionErrors((current) => ({ ...current, source: "原始文件仅支持 PPTX。" }));
      return;
    }
    try {
      const imported = await loadRevisionFiles(() => onImportReferences([sourceFile]));
      if (!imported) return;
      const [selected] = imported;
      if (!selected) {
        setRevisionErrors((current) => ({ ...current, source: "无法导入原始 PPT，请重试。" }));
        return;
      }
      acceptRevisionSource(selected, generation);
    } catch (error) {
      recordFailure("ppt-pro.revision-source.import", error);
      setRevisionErrors((current) => ({
        ...current,
        source: pptProInputError(error, "无法导入原始 PPT，请重试。"),
      }));
    }
  };

  const pickRevisionReferences = async () => {
    setRevisionErrors((current) => ({ ...current, references: undefined }));
    let selected: PickedFile[];
    try {
      const imported = await loadRevisionFiles(onPickReferences);
      if (!imported) return;
      selected = imported;
    } catch (error) {
      recordFailure("ppt-pro.revision-references.pick", error);
      setRevisionErrors((current) => ({
        ...current,
        references: "无法选择补充资料，请重试。",
      }));
      return;
    }
    const result = selectSupportedPptProReferences(selected, fileOwnership.release);
    if (result.message) {
      setRevisionErrors((current) => ({ ...current, references: result.message ?? undefined }));
    }
    setRevisionReferences((current) => (
      appendPptProReferences(current, result.files, fileOwnership.release)
    ));
  };

  const dropRevisionReferences = async (files: File[]) => {
    setRevisionErrors((current) => ({ ...current, references: undefined }));
    try {
      let abandoned = false;
      const result = await importPptProReferenceDrop(files, async (selected) => {
        const imported = await loadRevisionFiles(() => onImportReferences(selected));
        abandoned = imported === null;
        return imported ?? [];
      }, "reviseExisting");
      if (abandoned) return;
      if (result.message) {
        setRevisionErrors((current) => ({ ...current, references: result.message ?? undefined }));
      }
      const selected = result.files;
      if (selected) setRevisionReferences((current) => (
        appendPptProReferences(current, selected, fileOwnership.release)
      ));
    } catch (error) {
      recordFailure("ppt-pro.revision-references.import", error);
      setRevisionErrors((current) => ({
        ...current,
        references: pptProInputError(error, "无法导入补充资料，请重试。"),
      }));
    }
  };

  const startRevision = async (otherRequirements: string) => {
    const requirements = otherRequirements.trim();
    const nextErrors: PptProRevisionErrors = {};
    if (!revisionSource) nextErrors.source = "请上传需要修改的原始 PPT。";
    if (!requirements) nextErrors.requirements = "请描述需要修改的页面和具体要求。";
    setRevisionErrors(nextErrors);
    if (!available || revisionImports > 0 || !revisionSource || !requirements) {
      throw new Error("ppt_pro_revision_input_invalid");
    }
    revisionSubmissionPending.current = true;
    setRevisionPreparing(true);
    const submittedFiles = [revisionSource, ...revisionReferences];
    const submittedFileIds = submittedFiles.map((file) => file.id);
    fileOwnership.transfer(submittedFileIds);
    try {
      await onStartConversation({
        mode: "reviseExisting",
        sourcePptxFileId: revisionSource.id,
        referenceFileIds: revisionReferences.map((file) => file.id),
        otherRequirements: requirements,
      }, modelOptions);
    } catch (error) {
      fileOwnership.track(submittedFiles);
      setRevisionErrors((current) => ({
        ...current,
        start: pptProInputError(error, "未能开始修改，请检查原稿后重试。"),
      }));
      throw error;
    } finally {
      revisionSubmissionPending.current = false;
      setRevisionPreparing(false);
    }
  };

  if (mode === null) {
    return (
      <div className="ppt-pro-feature">
        <section aria-label="选择 PPT Pro 工作方式" className="ppt-pro-entry">
          {!available && unavailableReason ? (
            <div className="ppt-pro-banner" role="status">{unavailableReason}</div>
          ) : null}
          <header className="ppt-pro-heading">
            <p><Presentation aria-hidden="true" size={15} /> PPT Pro</p>
            <h1>从哪里开始？</h1>
            <span>新建完整演示文稿，或基于现有 PPT 只修改需要调整的页面</span>
          </header>
          <div className="ppt-pro-entry-grid">
            <button onClick={() => setMode("create")} type="button">
              <Presentation aria-hidden="true" size={24} />
              <strong>从头制作 PPT</strong>
              <span>定义场景、重点、页数和模板，制作一套完整 PPT</span>
            </button>
            <button onClick={() => setMode("reviseExisting")} type="button">
              <FilePenLine aria-hidden="true" size={24} />
              <strong>修改现有 PPT</strong>
              <span>上传原稿并说明修改要求，只处理局部页面</span>
            </button>
          </div>
        </section>
      </div>
    );
  }

  const modelSelection: PptProComposerModelSelection = {
    models,
    selectedModelId,
    initialReasoningEffort: reasoningEffort,
    onModelChange: (id, effort) => {
      setModelId(id);
      setReasoningEffort(effort === "max" ? "max" : "high");
    },
    onReasoningEffortChange: (effort) => setReasoningEffort(effort === "max" ? "max" : "high"),
  };

  if (mode === "reviseExisting") {
    return (
      <div className="ppt-pro-feature">
        {!available && unavailableReason ? (
          <div className="ppt-pro-banner" role="status">{unavailableReason}</div>
        ) : null}
        <PptProRevisionPage
          modelSelection={modelSelection}
          available={available}
          errors={revisionErrors}
          onBack={() => {
            fileOwnership.release([
              ...(revisionSource ? [revisionSource.id] : []),
              ...revisionReferences.map((file) => file.id),
            ]);
            setRevisionSource(null);
            setRevisionReferences([]);
            setRevisionRequirements("");
            setMode(null);
          }}
          onDropReferences={dropRevisionReferences}
          onDropSource={dropRevisionSource}
          onPickReferences={() => void pickRevisionReferences()}
          onPickSource={() => void pickRevisionSource()}
          onRemoveReference={(id) => {
            setRevisionReferences((current) => current.filter((file) => file.id !== id));
            fileOwnership.release([id]);
          }}
          onRemoveSource={() => {
            revisionSourceGeneration.current += 1;
            revisionSourceRef.current = null;
            if (revisionSource) {
              fileOwnership.release([revisionSource.id]);
            }
            setRevisionSource(null);
            setRevisionErrors((current) => ({ ...current, source: undefined, start: undefined }));
          }}
          onRequirementsChange={(value) => {
            if (revisionSubmissionPending.current && !value) return;
            if (value === revisionRequirements) return;
            setRevisionRequirements(value);
            setRevisionErrors((current) => ({
              ...current,
              requirements: undefined,
              start: undefined,
            }));
          }}
          onSubmit={startRevision}
          preparing={revisionPreparing}
          importing={revisionImports > 0}
          references={revisionReferences}
          requirements={revisionRequirements}
          source={revisionSource}
        />
      </div>
    );
  }

  return (
    <div className="ppt-pro-feature">
      <div className="ppt-pro-back-row">
        <button className="ppt-pro-back" onClick={() => {
          fileOwnership.release(draft.referenceFiles.map((file) => file.id));
          setDraft(freshDraft());
          setMode(null);
        }} type="button">
          <ArrowLeft aria-hidden="true" size={16} /> 返回
        </button>
      </div>
      {loadError ? (
        <div className="ppt-pro-banner" role="alert">模板加载失败，请稍后重试。</div>
      ) : null}
      {!available && unavailableReason ? (
        <div className="ppt-pro-banner" role="status">{unavailableReason}</div>
      ) : null}
      {uploadError ? <div className="ppt-pro-banner" role="alert">{uploadError}</div> : null}
      <PptProIntakePage
        modelSelection={modelSelection}
        available={available}
        busy={createPreparing}
        draft={draft}
        errors={errors}
        onDraftChange={(next) => {
          if (pendingTemplateSelectionId.current
            && (next.template.type !== "template"
              || next.template.templateId !== pendingTemplateSelectionId.current)) {
            pendingTemplateSelectionId.current = null;
          }
          setDraft(next);
          setErrors((current) => retainUnresolvedErrors(
            current,
            validatePptProDraft(next, templates.map((template) => template.id)),
          ));
          setStartError(null);
        }}
        onChooseRevision={() => setMode("reviseExisting")}
        onImportReferences={importOwnedReferences}
        onLoadTemplatePreview={onLoadTemplatePreview}
        onPickReferences={pickOwnedReferences}
        onRecompileTemplate={onRecompileTemplate
          ? (templateId) => void recompileTemplate(templateId)
          : undefined}
        onRenameTemplate={onRenameTemplate ? renameTemplate : undefined}
        onRemoveTemplate={(templateId) => void removeTemplate(templateId)}
        onReleaseReference={(fileId) => {
          fileOwnership.release([fileId]);
        }}
        onSubmit={start}
        onUploadTemplate={() => void uploadTemplate()}
        templates={templates}
        recompilePendingId={recompilePendingId}
        uploadPending={uploadPending}
        uploadPendingName={uploadPendingName}
        submissionError={startError}
      />
      {createPreparing ? (
        <p className="ppt-pro-preparing" role="status">正在检查资料并创建任务，请稍候…</p>
      ) : null}
    </div>
  );
}

function pptProInputError(error: unknown, fallback: string): string {
  if (!(error instanceof LocalApiError)) return fallback;
  if (error.code === "ppt_pro_unavailable") {
    return "PPT Pro 暂时不可用，请重启 Cata 后重试。";
  }
  if (error.code === "ppt_pro_source_not_local") {
    return "所选文件尚未下载到本机，请在系统文件管理器中下载完成后再重试。";
  }
  if (error.code === "ppt_pro_source_invalid") {
    return "所选文件为空、已损坏或暂时不可用，请重新选择后重试。";
  }
  return fallback;
}

function freshDraft(): PptProDraft {
  return {
    ...DEFAULT_PPT_PRO_DRAFT,
    focuses: [],
    pages: { type: "adaptive" },
    template: { type: "smartDesign", surface: "auto" },
    referenceFiles: [],
  };
}

async function pickTemplate(): Promise<PickedFile | null> {
  return (await pickPptProFiles("template"))[0] ?? null;
}

async function pickSourcePptx(): Promise<PickedFile | null> {
  return (await pickPptProFiles("source"))[0] ?? null;
}

async function pickReferences(): Promise<PickedFile[]> {
  return pickPptProFiles("reference");
}

async function importReferences(files: File[]): Promise<PickedFile[]> {
  return importPptProFiles(files, "reference");
}

function revisionSourceSelectionError(error: unknown): string {
  if (error instanceof Error && /PPT Pro file type is invalid/u.test(error.message)) {
    return "原始文件仅支持 PPTX。";
  }
  return "无法选择原始 PPT，请重试。";
}

function retainUnresolvedErrors(
  current: PptProDraftErrors,
  validation: PptProDraftErrors,
): PptProDraftErrors {
  return Object.fromEntries(
    Object.keys(current).flatMap((key) => {
      const field = key as keyof PptProDraftErrors;
      const message = validation[field];
      return message ? [[field, message]] : [];
    }),
  );
}
