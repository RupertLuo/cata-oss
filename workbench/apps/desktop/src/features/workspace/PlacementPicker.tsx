// Boundary: Workbench Renderer project placement UI; delegates folder selection and creation to the desktop host.

import {
  Check,
  ChevronDown,
  FolderClosed,
  FolderInput,
  FolderPlus,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type {
  PlacementTarget,
  ProjectResource,
  TaskResource,
} from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import "./PlacementPicker.css";

type ProjectConnector = () => Promise<ProjectResource | null | void> | ProjectResource | null | void;

export function PlacementPicker({
  failure,
  onChange,
  onCreateProject,
  onOpenProject,
  projects,
  tasksByProject,
  value,
}: {
  failure: AppFailure | null;
  onChange: (target: PlacementTarget) => Promise<void> | void;
  onCreateProject?: ProjectConnector;
  onOpenProject?: ProjectConnector;
  projects: ProjectResource[];
  tasksByProject: Record<string, TaskResource[]>;
  value: PlacementTarget;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [displayTarget, setDisplayTarget] = useState(value);
  const [localFailure, setLocalFailure] = useState<AppFailure | null>(null);
  const authorityRef = useRef(value);
  const authorityKey = placementKey(value);
  authorityRef.current = value;

  useEffect(() => {
    setDisplayTarget(value);
  }, [authorityKey, value]);

  const change = async (target: PlacementTarget) => {
    if (busy) return;
    setOpen(false);
    setDisplayTarget(target);
    setBusy(true);
    setLocalFailure(null);
    try {
      await onChange(target);
    } catch (error) {
      recordFailure("workspace.placement.change", error);
      setDisplayTarget(authorityRef.current);
      setLocalFailure(toAppFailure(error, {
        status: null,
        code: "placement_request_failed",
        message: "无法更新项目位置。",
        action: "请检查当前项目位置后重试。",
        retryable: null,
        diagnostic: null,
      }));
    } finally {
      setBusy(false);
    }
  };
  const connect = async (connector: ProjectConnector | undefined, action: "open" | "create") => {
    if (!connector || busy) return;
    setOpen(false);
    setBusy(true);
    setLocalFailure(null);
    try {
      const project = await connector();
      if (project) {
        const target = { type: "projectRoot", projectId: project.id } as const;
        setDisplayTarget(target);
        await onChange(target);
      }
    } catch (error) {
      recordFailure(action === "create" ? "project.create" : "project.open", error);
      setDisplayTarget(authorityRef.current);
      setLocalFailure(toAppFailure(error, {
        status: null,
        code: action === "create"
          ? "project_create_failed"
          : "project_open_failed",
        message: action === "create"
          ? "无法创建本地项目文件夹。"
          : "无法关联本地文件夹。",
        action: "请检查文件夹权限后重试。",
        retryable: null,
        diagnostic: null,
      }));
    } finally {
      setBusy(false);
    }
  };
  const label = placementLabel(displayTarget, projects, tasksByProject);
  const placementTargets: PlacementTarget[] = [
    { type: "temporary" },
    ...projects.flatMap((project) => [
      { type: "projectRoot", projectId: project.id } as const,
      ...(tasksByProject[project.id] ?? [])
        .filter((task) => !task.archivedAt)
        .map((task) => ({
          type: "task",
          projectId: project.id,
          taskId: task.id,
        }) as const),
    ]),
  ];

  return (
    <CatalystMenu.Root onOpenChange={setOpen} open={open}>
      <div className="placement-picker-wrap">
      <CatalystMenu.Trigger
        aria-expanded={open}
        aria-label={`当前项目：${label}`}
        className="placement-picker-trigger"
        disabled={busy}
      >
        <FolderClosed aria-hidden="true" size={15} />
        <span>{busy ? "正在更新项目…" : label}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </CatalystMenu.Trigger>
      <CatalystMenu.Portal>
        <CatalystMenu.Positioner align="start" side="top" sideOffset={8}>
          <CatalystMenu.Popup aria-label="选择项目与分组" className="placement-picker-menu">
          <CatalystMenu.RadioGroup
            onValueChange={(nextKey: string) => {
              const target = placementTargets.find(
                (candidate) => placementKey(candidate) === nextKey,
              );
              if (target) void change(target);
            }}
            value={placementKey(displayTarget)}
          >
            <CatalystMenu.RadioItem closeOnClick value="temporary">
              <FolderClosed aria-hidden="true" size={17} />
              <span><strong>临时任务</strong><small>不归入项目，不自动读取项目资料</small></span>
              {displayTarget.type === "temporary" ? <Check aria-hidden="true" size={16} /> : null}
            </CatalystMenu.RadioItem>
            {projects.map((project) => (
              <span className="placement-picker-project" key={project.id}>
                <CatalystMenu.RadioItem
                  closeOnClick
                  value={placementKey({ type: "projectRoot", projectId: project.id })}
                >
                  <FolderClosed aria-hidden="true" size={17} />
                  <span><strong>{project.name}</strong><small>项目根目录</small></span>
                  {displayTarget.type === "projectRoot" && displayTarget.projectId === project.id
                    ? <Check aria-hidden="true" size={16} />
                    : null}
                </CatalystMenu.RadioItem>
                {(tasksByProject[project.id] ?? []).filter((task) => !task.archivedAt).map((task) => {
                  const selected = displayTarget.type === "task"
                    && displayTarget.projectId === project.id
                    && displayTarget.taskId === task.id;
                  return (
                    <CatalystMenu.RadioItem
                      className="is-task"
                      closeOnClick
                      key={task.id}
                      value={placementKey({
                        type: "task",
                        projectId: project.id,
                        taskId: task.id,
                      })}
                    >
                      <span aria-hidden="true" className="placement-picker-branch">└</span>
                      <span><strong>{task.title}</strong><small>{project.name}中的分组</small></span>
                      {selected ? <Check aria-hidden="true" size={16} /> : null}
                    </CatalystMenu.RadioItem>
                  );
                })}
              </span>
            ))}
          </CatalystMenu.RadioGroup>
          <CatalystMenu.Separator className="placement-picker-divider" />
          <CatalystMenu.Item
            disabled={!onOpenProject}
            onClick={() => void connect(onOpenProject, "open")}
          >
            <FolderInput aria-hidden="true" size={17} />
            <span><strong>关联本地文件夹…</strong><small>将已有文件夹登记为项目并用于当前任务</small></span>
          </CatalystMenu.Item>
          <CatalystMenu.Item
            disabled={!onCreateProject}
            onClick={() => void connect(onCreateProject, "create")}
          >
            <FolderPlus aria-hidden="true" size={17} />
            <span><strong>新建本地文件夹…</strong><small>创建项目文件夹并立即关联当前任务</small></span>
          </CatalystMenu.Item>
          </CatalystMenu.Popup>
        </CatalystMenu.Positioner>
      </CatalystMenu.Portal>
      {failure || localFailure ? (
        <ErrorNotice
          compact
          context={failure ? "项目位置不可用" : "项目位置更新失败"}
          failure={failure ?? localFailure!}
        />
      ) : null}
    </div>
    </CatalystMenu.Root>
  );
}

function placementKey(target: PlacementTarget): string {
  if (target.type === "temporary") return "temporary";
  if (target.type === "projectRoot") return `project:${target.projectId}`;
  return `task:${target.projectId}:${target.taskId}`;
}

function placementLabel(
  target: PlacementTarget,
  projects: ProjectResource[],
  tasksByProject: Record<string, TaskResource[]>,
): string {
  if (target.type === "temporary") return "临时任务";
  const project = projects.find((candidate) => candidate.id === target.projectId);
  if (!project) return "项目不可用";
  if (target.type === "projectRoot") return project.name;
  const task = (tasksByProject[project.id] ?? []).find((candidate) => candidate.id === target.taskId);
  return task ? `${project.name} / ${task.title}` : project.name;
}
