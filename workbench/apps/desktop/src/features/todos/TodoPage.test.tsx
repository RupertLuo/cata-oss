import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TodoItemResource } from "../../local-backend/contracts";
import { TodoPage, type TodoCommands } from "./TodoPage";

// Core Renderer-component regressions: prove todo interactions and visible state with jsdom and
// file-local command fixtures. Trigger with TodoPage/editor/resource/presentation changes; minimum
// command: `pnpm --dir apps/desktop exec vitest run src/features/todos/TodoPage.test.tsx`. These
// tests do not prove real layout, Electron lifecycle, production bindings, or Backend persistence.

afterEach(cleanup);

const todo: TodoItemResource = {
  id: "todo-1",
  title: "准备评审",
  notes: null,
  completed: false,
  completedAt: null,
  project: null,
  tags: [],
  parentTodoId: null,
  priority: "medium",
  startAt: null,
  endAt: null,
  dueAt: null,
  allDay: false,
  createdAt: "2026-09-02T00:00:00.000Z",
  updatedAt: "2026-09-02T00:00:00.000Z",
};

describe("TodoPage", () => {
  it("renders the shared product titlebar around the view tabs and search", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };
    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);
    await screen.findByRole("button", { name: "完成 准备评审" });
    const titlebar = screen.getByRole("banner", { name: "待办导航" });
    expect(within(titlebar).getByRole("heading", { level: 1, name: "待办" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: "任务" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "日历" }));
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(within(titlebar).getByRole("tablist", { name: "待办视图" })).toBeInTheDocument();
    expect(within(titlebar).getByLabelText("搜索待办")).toBeInTheDocument();
  });

  it("tells an assistant update apart from a newly added task", async () => {
    const updated = { ...todo, startAt: "2026-09-21T01:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z" };
    const added = { ...todo, id: "todo-2", title: "新会议" };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn()
        .mockResolvedValueOnce({ revision: 2, items: [updated] })
        .mockResolvedValueOnce({ revision: 3, items: [{ ...updated, updatedAt: "2026-09-20T01:00:00.000Z" }, added] }),
    };
    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);
    await screen.findByRole("button", { name: "完成 准备评审" });
    fireEvent.click(screen.getByRole("button", { name: "AI 助手" }));
    const submit = async (text: string) => {
      fireEvent.change(screen.getByPlaceholderText(/创建、整理或安排任务/), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "提交日程需求" }));
    };
    await submit("准备评审定在明天九点");
    expect(await screen.findByText("已更新 1 项日程")).toBeInTheDocument();
    await submit("评审改到十点，再加一个新会议");
    expect(await screen.findByText("已添加 1 项、更新 1 项日程")).toBeInTheDocument();
  });

  it("preserves automatic keyboard activation when switching task views", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };
    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);
    await screen.findByRole("button", { name: "完成 准备评审" });
    const tasks = screen.getByRole("tab", { name: "任务 1" });
    tasks.focus();
    fireEvent.keyDown(tasks, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "已完成" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "已完成" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(tasks).toHaveFocus();
    expect(tasks).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "完成 准备评审" })).toBeInTheDocument();
  });

  it("removes a task from the active list after it is completed", async () => {
    const onOpenCountChange = vi.fn();
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn()
        .mockResolvedValueOnce({
          revision: 2,
          items: [{ ...todo, completed: true, completedAt: "2026-09-02T08:00:00.000Z" }],
        })
        .mockResolvedValueOnce({ revision: 3, items: [todo] }),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={onOpenCountChange} />);

    fireEvent.click(await screen.findByRole("button", { name: "完成 准备评审" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText("准备评审")).not.toBeInTheDocument());
    expect(onOpenCountChange).toHaveBeenLastCalledWith(0);

    expect(screen.getByRole("tab", { name: "任务 0" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "已完成" }));
    fireEvent.click(await screen.findByRole("button", { name: "恢复 准备评审" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("tab", { name: /^任务/ }));
    expect(await screen.findByRole("button", { name: "完成 准备评审" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "任务 1" })).toBeInTheDocument();
    expect(onOpenCountChange).toHaveBeenLastCalledWith(1);
  });

  it("undoes task completion from the confirmation toast", async () => {
    let current = { revision: 1, items: [todo] };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockImplementation(async () => current),
      updateTodos: vi.fn().mockImplementation(async (request) => {
        current = { revision: current.revision + 1, items: request.items };
        return current;
      }),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "完成 准备评审" }));
    fireEvent.click(await screen.findByRole("button", { name: "撤销" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "完成 准备评审" })).toBeInTheDocument();
    expect(screen.getByText("已撤销")).toBeInTheDocument();
  });

  it("preserves rapid changes to different tasks", async () => {
    const second = { ...todo, id: "todo-2", title: "确认预算" };
    let current = { revision: 1, items: [todo, second] };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockImplementation(async () => current),
      updateTodos: vi.fn().mockImplementation(async (request) => {
        if (request.expectedRevision !== current.revision) throw new Error("revision conflict");
        current = { revision: current.revision + 1, items: request.items };
        return current;
      }),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "完成 准备评审" }));
    fireEvent.click(screen.getByRole("button", { name: "完成 确认预算" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("tab", { name: "任务 0" })).toBeInTheDocument());
  });

  it("counts every open task on the tasks tab regardless of search", async () => {
    const second = { ...todo, id: "todo-2", title: "确认预算" };
    const done = { ...todo, id: "todo-3", title: "归档", completed: true, completedAt: "2026-09-02T08:00:00.000Z" };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo, second, done] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    expect(await screen.findByRole("tab", { name: "任务 2" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "已完成" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("搜索待办"), { target: { value: "预算" } });
    await waitFor(() => expect(screen.queryByText("准备评审")).not.toBeInTheDocument());
    expect(screen.getByRole("tab", { name: "任务 2" })).toBeInTheDocument();
  });

  it("requires open subtasks to be completed before their parent", async () => {
    const parent = { ...todo, id: "todo-parent", title: "发布准备" };
    const child = { ...todo, id: "todo-child", title: "确认文案", parentTodoId: parent.id };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [parent, child] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "完成 发布准备" }));

    expect(commands.updateTodos).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("请先完成所有子任务");
  });

  it("deletes a task only after the confirmation dialog is accepted", async () => {
    const second = { ...todo, id: "todo-2", title: "确认预算" };
    const onOpenCountChange = vi.fn();
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo, second] }),
      updateTodos: vi.fn().mockImplementation(async (request) => ({ revision: 2, items: request.items })),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={onOpenCountChange} />);

    fireEvent.click(await screen.findByRole("button", { name: "删除 准备评审" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("永久删除");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(commands.updateTodos).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "删除 准备评审" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledOnce());
    expect(commands.updateTodos).toHaveBeenCalledWith({ expectedRevision: 1, items: [second] });
    await waitFor(() => expect(screen.queryByRole("button", { name: "完成 准备评审" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "完成 确认预算" })).toBeInTheDocument();
    expect(onOpenCountChange).toHaveBeenLastCalledWith(1);
  });

  it("keeps the parent when a subtask is deleted", async () => {
    const parent = { ...todo, id: "todo-parent", title: "发布准备" };
    const child = { ...todo, id: "todo-child", title: "确认文案", parentTodoId: parent.id };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [parent, child] }),
      updateTodos: vi.fn().mockImplementation(async (request) => ({ revision: 2, items: request.items })),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "删除 确认文案" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledWith({ expectedRevision: 1, items: [parent] }));
    expect(await screen.findByText("已删除「确认文案」")).toBeInTheDocument();
  });

  it("deletes subtasks together with their parent", async () => {
    const parent = { ...todo, id: "todo-parent", title: "发布准备" };
    const child = { ...todo, id: "todo-child", title: "确认文案", parentTodoId: parent.id };
    const other = { ...todo, id: "todo-other", title: "确认预算" };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [parent, child, other] }),
      updateTodos: vi.fn().mockImplementation(async (request) => ({ revision: 2, items: request.items })),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "删除 发布准备" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("将同时删除它的 1 个子任务");
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledWith({ expectedRevision: 1, items: [other] }));
    expect(await screen.findByText("已删除「发布准备」及 1 个子任务")).toBeInTheDocument();
  });

  it("deletes the open task from its detail panel and closes the panel", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn().mockImplementation(async (request) => ({ revision: 2, items: request.items })),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑 准备评审" }));
    fireEvent.click(screen.getByRole("button", { name: "删除任务" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledWith({ expectedRevision: 1, items: [] }));
    await waitFor(() => expect(screen.queryByRole("complementary")).not.toBeInTheDocument());
  });

  it("filters the active list to unscheduled tasks", async () => {
    const scheduled = {
      ...todo,
      id: "todo-2",
      title: "已经排期的任务",
      startAt: "2026-09-03T01:00:00.000Z",
    };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo, scheduled] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    expect(await screen.findByText("已经排期的任务")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "筛选未安排" }));

    expect(screen.getByText("准备评审")).toBeInTheDocument();
    expect(screen.queryByText("已经排期的任务")).not.toBeInTheDocument();
  });

  it("opens unscheduled tasks beside the calendar without treating a deadline as a plan", async () => {
    const deadlineOnly = { ...todo, dueAt: "2026-09-30T10:00:00.000Z" };
    const scheduled = {
      ...todo,
      id: "todo-2",
      title: "已经排期的任务",
      startAt: new Date().toISOString(),
    };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [deadlineOnly, scheduled] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("tab", { name: "日历" }));
    fireEvent.click(screen.getByRole("button", { name: "未安排" }));

    expect(screen.getByRole("complementary", { name: "辅助面板：未安排任务" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /准备评审/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /已经排期的任务.*拖/ })).not.toBeInTheDocument();
  });

  it("opens task details from a calendar event", async () => {
    const start = new Date();
    start.setHours(10, 0, 0, 0);
    const scheduled = { ...todo, startAt: start.toISOString() };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [scheduled] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("tab", { name: "日历" }));
    fireEvent.click(await screen.findByText("准备评审"));

    expect(screen.getByRole("complementary", { name: "辅助面板：任务详情" })).toBeInTheDocument();
    expect(screen.getByLabelText("任务名称")).toHaveValue("准备评审");
    expect(screen.getByRole("button", { name: "标记完成" })).toBeInTheDocument();
  });

  it("uses one shared side panel for assistant and task creation", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /AI 助手/ }));
    expect(screen.getByRole("complementary", { name: "辅助面板：AI 助手" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /新建任务/ }));
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    expect(screen.getByRole("complementary", { name: "辅助面板：新建任务" })).toBeInTheDocument();
    expect(screen.queryByLabelText("告诉 AI 助手日程需求")).not.toBeInTheDocument();
    expect(screen.getByLabelText("任务名称")).toBeInTheDocument();
  });

  it("attaches a pasted screenshot to the assistant request", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /AI 助手/ }));
    const file = new File(["png"], "日程.png", { type: "image/png" });
    fireEvent.paste(screen.getByLabelText("告诉 AI 助手日程需求"), { clipboardData: { files: [file] } });

    expect(await screen.findByText("日程.png")).toBeInTheDocument();
    expect(document.querySelector(".todo-attachment-chip img")).toHaveAttribute("src", expect.stringMatching(/^data:image\/png/));
    expect(screen.getByRole("button", { name: "移除附件" })).toBeInTheDocument();
  });

  it("attaches a dropped screenshot and rejects files that are not images", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /AI 助手/ }));
    const input = screen.getByLabelText("告诉 AI 助手日程需求");
    const pdf = new File(["pdf"], "日程.pdf", { type: "application/pdf" });
    fireEvent.drop(input, { dataTransfer: { files: [pdf], types: ["Files"] } });

    expect(screen.getByRole("status")).toHaveTextContent("仅支持 PNG、JPG、WebP 图片。");
    // A FileReader result lands asynchronously; give a wrongly accepted file time to show up.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("button", { name: "移除附件" })).not.toBeInTheDocument();

    const image = new File(["webp"], "日程.webp", { type: "image/webp" });
    fireEvent.drop(input, { dataTransfer: { files: [image], types: ["Files"] } });

    expect(await screen.findByText("日程.webp")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("submits the assistant request with Enter but not Shift+Enter", async () => {
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn().mockResolvedValue({ revision: 2, items: [todo] }),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: /AI 助手/ }));
    const input = screen.getByLabelText("告诉 AI 助手日程需求");
    fireEvent.change(input, { target: { value: "明天下午三点开会" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(commands.aiCreateTodos).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(commands.aiCreateTodos).toHaveBeenCalledOnce());
    expect(commands.aiCreateTodos).toHaveBeenCalledWith(expect.objectContaining({ text: "明天下午三点开会", imageDataUrl: null }));
  });

  it("filters tasks by their project and tag", async () => {
    const product = { ...todo, id: "todo-product", title: "评审原型", project: "产品发布", tags: ["设计"] };
    const operations = { ...todo, id: "todo-operations", title: "安排活动", project: "运营", tags: ["市场"] };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [product, operations] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    expect(await screen.findByText("安排活动")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("筛选项目"), { target: { value: "产品发布" } });
    expect(screen.getByText("评审原型")).toBeInTheDocument();
    expect(screen.queryByText("安排活动")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("筛选标签"), { target: { value: "设计" } });
    expect(screen.getByText("评审原型")).toBeInTheDocument();
  });

  it("filters completed history by completion date", async () => {
    const completedToday = { ...todo, id: "todo-2", title: "今天完成", completed: true, completedAt: new Date().toISOString() };
    const completedEarlier = { ...todo, id: "todo-3", title: "较早完成", completed: true, completedAt: "2020-01-01T00:00:00.000Z" };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [completedToday, completedEarlier] }),
      updateTodos: vi.fn(),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    await screen.findByRole("tab", { name: "任务 0" });
    fireEvent.click(screen.getByRole("tab", { name: "已完成" }));
    expect(screen.getByText("较早完成")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "筛选已完成今天" }));

    expect(screen.getByText("今天完成")).toBeInTheDocument();
    expect(screen.queryByText("较早完成")).not.toBeInTheDocument();
  });

  it("edits task details after creation", async () => {
    const parent = { ...todo, id: "todo-parent", title: "产品发布" };
    const commands: TodoCommands = {
      readTodos: vi.fn().mockResolvedValue({ revision: 1, items: [todo, parent] }),
      updateTodos: vi.fn().mockResolvedValue({ revision: 2, items: [todo] }),
      aiCreateTodos: vi.fn(),
    };

    render(<TodoPage commands={commands} onOpenCountChange={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "编辑 准备评审" }));
    fireEvent.change(screen.getByLabelText("任务备注"), { target: { value: "补充材料" } });
    fireEvent.change(screen.getByLabelText("截止时间"), { target: { value: "2026-09-04T10:00" } });
    fireEvent.change(screen.getByLabelText("优先级"), { target: { value: "high" } });
    fireEvent.change(screen.getByLabelText("项目"), { target: { value: "发布准备" } });
    fireEvent.change(screen.getByLabelText("标签"), { target: { value: "设计, 评审" } });
    fireEvent.change(screen.getByLabelText("父任务"), { target: { value: "todo-parent" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(commands.updateTodos).toHaveBeenCalledOnce());
    expect(commands.updateTodos).toHaveBeenCalledWith(expect.objectContaining({
      items: expect.arrayContaining([expect.objectContaining({
        notes: "补充材料",
        dueAt: new Date("2026-09-04T10:00").toISOString(),
        priority: "high",
        project: "发布准备",
        tags: ["设计", "评审"],
        parentTodoId: "todo-parent",
      })]),
    }));
  });
});
