import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskDataSourcePicker } from "./TaskDataSourcePicker";
import { defaultDataSources } from "../../local-backend/contracts/data-sources";
import { sendConnectedTurn } from "../conversation/binding";
import { createWorkbenchStore } from "../../state/workbench-store";

afterEach(cleanup);
it("persists selection before the first model turn and stops on failed persistence", async () => {
  const sequence: string[] = [];
  const selection = { ...defaultDataSources(), marketData: false };
  const commands = {
    movePlacement: vi.fn(),
    setDraftPlacement: vi.fn(),
    steerTurn: vi.fn(),
    archiveThread: vi.fn(async () => undefined),
    writeTaskDataSources: vi.fn(async () => {
      sequence.push("selection");
      return { revision: 1, selection };
    }),
    startTurn: vi.fn(async () => {
      sequence.push("turn");
    }),
  };
  const args = {
    commands,
    dataSources: selection,
    draftThread: true,
    leaveDraftMode: vi.fn(),
    prompt: "research",
    skills: [],
    store: createWorkbenchStore(),
    startNativeThread: vi.fn(async () => ({ id: "new" })),
  };
  await sendConnectedTurn(args);
  expect(sequence).toEqual(["selection", "turn"]);
  commands.startTurn.mockClear();
  const failure = new Error("unavailable");
  commands.writeTaskDataSources.mockRejectedValueOnce(failure);
  await expect(sendConnectedTurn(args)).rejects.toBe(failure);
  expect(commands.startTurn).not.toHaveBeenCalled();
  expect(commands.archiveThread).toHaveBeenCalledWith("new");
});
it("replays an uncertain save with its original request ID", async () => {
  const selection = defaultDataSources();
  const read = vi.fn(async () => ({ revision: 2, selection }));
  const write = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost reply"))
    .mockResolvedValueOnce({
      revision: 3,
      selection: { ...selection, marketData: false },
    });
  const onBusyChange = vi.fn();
  render(
    <TaskDataSourcePicker
      threadId="thread"
      actions={{ readTaskDataSources: read, writeTaskDataSources: write }}
      draftSelection={selection}
      onDraftChange={vi.fn()}
      onBusyChange={onBusyChange}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /数据源/ }));
  await waitFor(() =>
    expect(
      screen.getByRole("checkbox", { name: /结构化财务数据/ }),
    ).not.toBeDisabled(),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /结构化财务数据/ }));
  fireEvent.click(await screen.findByRole("button", { name: "重试保存" }));
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(write.mock.calls[0][3]).toBe(write.mock.calls[1][3]);
  await waitFor(() =>
    expect(
      screen.getByRole("checkbox", { name: /结构化财务数据/ }),
    ).not.toBeChecked(),
  );
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
});
it("ignores a previous task's delayed source response", async () => {
  let finish!: (value: unknown) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ revision: 0, selection: defaultDataSources() });
  const props = {
    actions: { readTaskDataSources: read },
    draftSelection: defaultDataSources(),
    onDraftChange: vi.fn(),
    onBusyChange: vi.fn(),
  };
  const view = render(<TaskDataSourcePicker {...props} threadId="first" />);
  view.rerender(<TaskDataSourcePicker {...props} threadId="second" />);
  fireEvent.click(screen.getByRole("button", { name: /数据源/ }));
  await act(async () =>
    finish({
      revision: 9,
      selection: { ...defaultDataSources(), marketData: false },
    }),
  );
  expect(
    screen.getByRole("checkbox", { name: /结构化财务数据/ }),
  ).toBeChecked();
});

it("clears old account selection responses and displays the new account's actual status", async () => {
  let finish!: (value: unknown) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ revision: 0, selection: defaultDataSources() });
  const props = {
    threadId: "thread",
    actions: { readTaskDataSources: read },
    draftSelection: defaultDataSources(),
    onDraftChange: vi.fn(),
    onBusyChange: vi.fn(),
  };
  const account = {
    authenticated: true,
    access: "active" as const,
    accountId: "first",
    accountEpoch: 1,
    authoritySource: "live" as const,
    capabilities: [],
  };
  const view = render(<TaskDataSourcePicker {...props} account={account} />);
  view.rerender(
    <TaskDataSourcePicker
      {...props}
      account={{ ...account, accountId: "second", accountEpoch: 2 }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /数据源/ }));
  await act(async () =>
    finish({
      revision: 9,
      selection: { ...defaultDataSources(), marketData: false },
    }),
  );
  expect(
    screen.getByRole("checkbox", { name: /结构化财务数据/ }),
  ).toBeChecked();
  expect(screen.getByText("数据授权待查询确认")).toBeInTheDocument();
  view.rerender(
    <TaskDataSourcePicker
      {...props}
      account={{
        ...account,
        authenticated: false,
        access: "expired",
        accountEpoch: 3,
      }}
    />,
  );
  expect(screen.getAllByText("账号访问已过期").length).toBeGreaterThan(0);
  expect(screen.queryByText("数据授权待查询确认")).not.toBeInTheDocument();
});
/**
 * 证明：窄工具栏收起入口文字时，"已限定" 状态仍可单独保留。
 * 类别：核心回归（Renderer 组件契约），与本文件其余的选择持久化编排用例不同组。
 * Fixture owner / 隔离：组件自身渲染，无共享 fixture。
 * 触发：trigger 内的标签/徽标结构或 Composer 工具栏收缩规则变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/data-sources/TaskDataSourcePicker.test.tsx
 * 不证明：真实浏览器下的收缩几何（由 conversation-css.test.ts 与人工核对覆盖）。
 */
it("keeps the trigger label and the limited badge separately addressable", () => {
  render(
    <TaskDataSourcePicker
      threadId={null}
      actions={{ readTaskDataSources: vi.fn() }}
      draftSelection={{ ...defaultDataSources(), marketData: false }}
      onDraftChange={vi.fn()}
      onBusyChange={vi.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name: /数据源/ });
  expect(trigger.querySelector(".task-sources__label")?.textContent).toBe(
    "数据源",
  );
  expect(trigger.querySelector(".task-sources__badge")?.textContent).toBe(
    "已限定",
  );
});
