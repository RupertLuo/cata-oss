// Boundary: Renderer tests for project placement and local-folder connection actions.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProjectResource, TaskResource } from "../../local-backend/contracts";
import { PlacementPicker } from "./PlacementPicker";

const placementFailure = {
  status: 409,
  code: "placement_revision_conflict",
  message: "The project placement changed elsewhere.",
  action: "Review the refreshed placement and retry.",
  retryable: true,
  diagnostic: {
    source: "local-core" as const,
    rawCode: "PLACEMENT_STALE",
    rawMessage: "Expected revision 1 but found 2.",
    rawAction: null,
  },
};

const project: ProjectResource = {
  id: "project-1",
  name: "Alpha",
  root: "D:/work/alpha",
  createdAt: 1,
  updatedAt: 2,
};
const task: TaskResource = {
  id: "task-1",
  projectId: "project-1",
  parentTaskId: null,
  title: "Research",
  archivedAt: null,
  createdAt: 1,
  updatedAt: 2,
};

afterEach(cleanup);

describe("PlacementPicker", () => {
  it("labels a failed placement read without suggesting a folder permission change", () => {
    render(<PlacementPicker
      failure={{ ...placementFailure, code: "project_not_found", status: 404 }}
      onChange={vi.fn()}
      projects={[]}
      tasksByProject={{}}
      value={{ type: "temporary" }}
    />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("项目位置不可用");
    expect(alert).toHaveTextContent("当前账号无法访问此项目");
    expect(alert).not.toHaveTextContent("项目位置更新失败");
    expect(alert).not.toHaveTextContent("文件是否仍存在");
  });
  it("renders the exact placement failure with its diagnostic", () => {
    render(
      <PlacementPicker
        failure={placementFailure}
        onChange={vi.fn()}
        projects={[project]}
        tasksByProject={{}}
        value={{ type: "projectRoot", projectId: project.id }}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(alert).toHaveTextContent("项目位置已在其他窗口更新。");
    expect(alert).not.toHaveTextContent(placementFailure.message);
    expect(alert).not.toHaveTextContent("PLACEMENT_STALE");
    expect(screen.getByText("PLACEMENT_STALE")).not.toBeVisible();
  });

  it("emits a placement target without sending a Turn", async () => {
    const change = vi.fn(async () => undefined);
    render(
      <PlacementPicker
        failure={null}
        onChange={change}
        projects={[project]}
        tasksByProject={{ "project-1": [task] }}
        value={{ type: "temporary" }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前项目：临时任务" }));
    expect(screen.getByRole("menuitemradio", { name: /临时任务/ }))
      .toHaveAttribute("data-checked");
    expect(screen.getByRole("menuitemradio", { name: /Research/ }))
      .toHaveAttribute("data-unchecked");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Research/ }));
    await waitFor(() => expect(change).toHaveBeenCalledWith({
      type: "task",
      projectId: "project-1",
      taskId: "task-1",
    }));
  });

  it("shows the requested placement immediately and restores authority on failure", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    render(
      <PlacementPicker
        failure={null}
        onChange={() => pending}
        projects={[project]}
        tasksByProject={{ "project-1": [task] }}
        value={{ type: "temporary" }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前项目：临时任务" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Research/ }));
    expect(screen.getByRole("button", { name: "当前项目：Alpha / Research" })).toBeVisible();

    reject(new Error("save failed"));
    await waitFor(() => expect(
      screen.getByRole("button", { name: "当前项目：临时任务" }),
    ).toBeVisible());
  });

  it("connects an existing local folder and selects the registered project", async () => {
    const change = vi.fn(async () => undefined);
    const openProject = vi.fn(async () => ({ ...project, id: "project-opened" }));
    render(
      <PlacementPicker
        failure={null}
        onChange={change}
        onOpenProject={openProject}
        projects={[]}
        tasksByProject={{}}
        value={{ type: "temporary" }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前项目：临时任务" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /关联本地文件夹/ }));
    await waitFor(() => expect(openProject).toHaveBeenCalledOnce());
    expect(change).toHaveBeenCalledWith({ type: "projectRoot", projectId: "project-opened" });
  });

  it("creates a local folder and selects the new project", async () => {
    const change = vi.fn(async () => undefined);
    const createProject = vi.fn(async () => ({ ...project, id: "project-created" }));
    render(
      <PlacementPicker
        failure={null}
        onChange={change}
        onCreateProject={createProject}
        projects={[]}
        tasksByProject={{}}
        value={{ type: "temporary" }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前项目：临时任务" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /新建本地文件夹/ }));
    await waitFor(() => expect(createProject).toHaveBeenCalledOnce());
    expect(change).toHaveBeenCalledWith({ type: "projectRoot", projectId: "project-created" });
  });

  it("shows a recoverable message when changing the project fails", async () => {
    render(
      <PlacementPicker
        failure={null}
        onChange={vi.fn(async () => Promise.reject(new Error("offline")))}
        projects={[project]}
        tasksByProject={{}}
        value={{ type: "temporary" }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前项目：临时任务" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Alpha/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法更新项目位置");
  });

  it("keeps the selected draft visible with a revision conflict message", () => {
    render(
      <PlacementPicker
        failure={placementFailure}
        onChange={vi.fn()}
        projects={[project]}
        tasksByProject={{}}
        value={{ type: "projectRoot", projectId: project.id }}
      />,
    );
    expect(screen.getByRole("button", { name: "当前项目：Alpha" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("项目位置已在其他窗口更新。");
  });
});
