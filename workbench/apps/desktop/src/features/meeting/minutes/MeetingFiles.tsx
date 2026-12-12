import { Download, Eye } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type {
  MeetingDetailResource,
  MeetingFileResource,
  MinuteKind,
  MinuteVersionResource,
} from "../../../local-backend/meeting";
import { copyArtifactContent } from "../../../platform/artifact-open";
import { recordFailure } from "../../../platform/error-diagnostics";
import { CatalystMenu } from "../../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { FileTypeIcon } from "../../files/FileTypeIcon";
import { LibrarySaveMenuItems } from "../../library/LibraryContext";
import { MinuteVersionSelect } from "./MinuteVersionSelect";

/**
 * Meeting files live inside the meeting library, where the backend re-checks each file's digest
 * before it hands out a path. Anything that walks the customer to the original file would let an
 * outside edit make that minute unavailable, so the menu keeps to actions that only read.
 */
interface MeetingFileMenu {
  path: string;
  label: string;
  saveTitle: string;
  x: number;
  y: number;
}

const MINUTE_ORDER: MinuteKind[] = ["detailed", "brief", "redacted"];

export function MeetingFiles({
  canGenerateMissing = true,
  exportBusy = false,
  meeting,
  onExport,
  onGenerateMissing,
  onPreview,
}: {
  canGenerateMissing?: boolean;
  exportBusy?: boolean;
  meeting: MeetingDetailResource;
  onExport(file: MeetingFileResource): void;
  onGenerateMissing?(): void;
  onPreview(file: MeetingFileResource, versionId?: string): void;
}) {
  const versions = useMemo(() => groupVersions(meeting.minuteVersions), [meeting.minuteVersions]);
  const generatedKinds = new Set(meeting.minuteVersions.map((version) => version.minuteKind));
  const latest = latestSelection(versions);
  const latestKey = MINUTE_ORDER.map((kind) => `${kind}:${latest[kind] ?? ""}`).join("|");
  const latestSeen = useRef<{ key: string; meetingId: string } | null>(null);
  const [selected, setSelected] = useState<Partial<Record<MinuteKind, string>>>(latest);
  useEffect(() => {
    const previous = latestSeen.current;
    if (!previous || previous.meetingId !== meeting.meetingId) {
      setSelected(latest);
    } else if (previous.key !== latestKey) {
      setSelected((current) => {
        const next = { ...current };
        for (const kind of MINUTE_ORDER) {
          const previousLatest = previous.key
            .split("|")
            .find((item) => item.startsWith(`${kind}:`))
            ?.slice(kind.length + 1);
          if (latest[kind] && latest[kind] !== previousLatest) next[kind] = latest[kind];
        }
        return next;
      });
    }
    latestSeen.current = { key: latestKey, meetingId: meeting.meetingId };
  }, [latestKey, meeting.meetingId]);

  const [menu, setMenu] = useState<MeetingFileMenu | null>(null);
  const [copyFailure, setCopyFailure] = useState<AppFailure | null>(null);
  useEffect(() => {
    setMenu(null);
    setCopyFailure(null);
  }, [meeting.meetingId]);
  const menuAnchor = useMemo(() => ({
    getBoundingClientRect: () => DOMRect.fromRect({
      height: 0,
      width: 0,
      x: menu?.x ?? 0,
      y: menu?.y ?? 0,
    }),
  }), [menu?.x, menu?.y]);
  const openMenu = (event: MouseEvent, path: string, label: string) => {
    event.preventDefault();
    setCopyFailure(null);
    setMenu({
      label,
      path,
      saveTitle: `${meeting.title} - ${label}`,
      x: event.clientX,
      y: event.clientY,
    });
  };
  const copyContent = (path: string) => {
    setMenu(null);
    setCopyFailure(null);
    void copyArtifactContent(path).catch((error) => {
      recordFailure("meeting.file.copyContent", error);
      setCopyFailure(toAppFailure(error, {
        status: null,
        code: "file_copy_content_failed",
        message: "复制文件内容失败。",
        action: "请确认文件仍然存在后重试。",
        retryable: true,
        diagnostic: null,
      }));
    });
  };

  return (
    <section aria-label="会议文件" className="meeting-files">
      <header>
        <div>
          <small>会议产物</small>
          <h3>会议文件</h3>
        </div>
        <span className="meeting-files-header-actions">
          <span>纪要版本按修改时间排序</span>
          {canGenerateMissing && generatedKinds.size < MINUTE_ORDER.length && onGenerateMissing ? (
            <button
              className="secondary-button compact"
              onClick={onGenerateMissing}
              type="button"
            >
              生成其他版本
            </button>
          ) : null}
        </span>
      </header>
      {copyFailure ? (
        <ErrorNotice compact context="文件操作失败" failure={copyFailure} />
      ) : null}
      <ul>
        {meeting.recordings.map((recording) => (
          <FileRow
            actionLabel={`录音：${recording.name}`}
            exportDisabled={exportBusy}
            file={recording}
            key={recording.fileId}
            label={recording.name}
            meta={recording.mimeType === "audio/mp4" ? "压缩录音" : "原始录音"}
            onExport={onExport}
            onOpenMenu={openMenu}
            rowLabel={`录音：${recording.name}`}
          />
        ))}
        {meeting.transcript ? (
          <FileRow
            exportDisabled={exportBusy}
            file={meeting.transcript}
            key={meeting.transcript.fileId}
            label="高质量逐字稿"
            meta="最终稿"
            onExport={onExport}
            onOpenMenu={openMenu}
            onPreview={(file) => onPreview(file)}
          />
        ) : null}
        {MINUTE_ORDER.flatMap((kind) => {
          const kindVersions = versions[kind] ?? [];
          const versionId = selected[kind] ?? kindVersions[0]?.versionId;
          const version = kindVersions.find((candidate) => candidate.versionId === versionId);
          if (!version) return [];
          const label = `${minuteKindLabel(kind)}会议纪要`;
          return [(
            <FileRow
              exportDisabled={exportBusy}
              file={version}
              key={kind}
              label={label}
              meta="AI 会议纪要"
              onExport={onExport}
              onOpenMenu={openMenu}
              onPreview={(file) => onPreview(file, version.versionId)}
              versionSelect={kindVersions.length > 1 ? (
                <MinuteVersionSelect
                  label={minuteKindLabel(kind)}
                  onChange={(nextVersionId) => setSelected((current) => ({
                    ...current,
                    [kind]: nextVersionId,
                  }))}
                  value={version.versionId}
                  versions={kindVersions}
                />
              ) : null}
            />
          )];
        })}
      </ul>
      {menu ? (
        <CatalystMenu.Root
          onOpenChange={(open) => {
            if (!open) setMenu(null);
          }}
          open
        >
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner
              align="start"
              anchor={menuAnchor}
              positionMethod="fixed"
              sideOffset={0}
            >
              <CatalystMenu.Popup
                aria-label={`${menu.label} 文件操作`}
                className="catalyst-action-menu"
                finalFocus={false}
              >
                <CatalystMenu.Group>
                  <CatalystMenu.Item onClick={() => copyContent(menu.path)}>
                    复制文件内容
                  </CatalystMenu.Item>
                </CatalystMenu.Group>
                <LibrarySaveMenuItems
                  source={{ kind: "file", absolutePath: menu.path }}
                  title={menu.saveTitle}
                />
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>
      ) : null}
    </section>
  );
}

function FileRow({
  actionLabel,
  exportDisabled = false,
  file,
  label,
  meta,
  onExport,
  onOpenMenu,
  onPreview,
  rowLabel,
  versionSelect,
}: {
  actionLabel?: string;
  exportDisabled?: boolean;
  file?: MeetingFileResource;
  label: string;
  meta: string;
  onExport?(file: MeetingFileResource): void;
  onOpenMenu?(event: MouseEvent, path: string, label: string): void;
  onPreview?(file: MeetingFileResource): void;
  rowLabel?: string;
  versionSelect?: ReactNode;
}) {
  const unavailable = file && !file.previewPath && !file.exportPath;
  const accessibleLabel = actionLabel ?? label;
  // The same trusted path the row's own preview and download use; a row without one is the row
  // that already tells the customer its file is unavailable.
  const path = file?.previewPath ?? file?.exportPath ?? null;
  return (
    <li
      aria-label={rowLabel ?? label}
      onContextMenu={path
        ? (event) => onOpenMenu?.(event, path, label)
        : undefined}
    >
      <FileTypeIcon kind="file" name={file?.name ?? label} />
      <span className="meeting-file-copy">
        <strong>{label}</strong>
        <small>{meta}</small>
      </span>
      {versionSelect}
      {unavailable ? (
        <span className="meeting-file-unavailable" role="status">文件不可用</span>
      ) : file ? (
        <span className="meeting-file-actions">
          {file.previewPath && onPreview ? (
            <button
              aria-label={`预览${accessibleLabel}`}
              onClick={() => onPreview(file)}
              type="button"
            >
              <Eye aria-hidden="true" size={16} />
            </button>
          ) : null}
          {file.exportPath && onExport ? (
            <button
              aria-label={`下载${accessibleLabel}`}
              disabled={exportDisabled}
              onClick={() => onExport(file)}
              type="button"
            >
              <Download aria-hidden="true" size={16} />
            </button>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

function groupVersions(
  allVersions: MinuteVersionResource[],
): Partial<Record<MinuteKind, MinuteVersionResource[]>> {
  const grouped: Partial<Record<MinuteKind, MinuteVersionResource[]>> = {};
  for (const kind of MINUTE_ORDER) {
    grouped[kind] = allVersions
      .filter((version) => version.minuteKind === kind)
      .sort((left, right) => (
        right.modifiedAtMs - left.modifiedAtMs
        || right.versionId.localeCompare(left.versionId)
      ));
  }
  return grouped;
}

function latestSelection(
  versions: Partial<Record<MinuteKind, MinuteVersionResource[]>>,
): Partial<Record<MinuteKind, string>> {
  return Object.fromEntries(MINUTE_ORDER.flatMap((kind) => (
    versions[kind]?.[0] ? [[kind, versions[kind]![0].versionId]] : []
  )));
}

export function minuteKindLabel(kind: MinuteKind): string {
  switch (kind) {
    case "detailed": return "详细版";
    case "brief": return "精简版";
    case "redacted": return "脱敏版";
  }
}
