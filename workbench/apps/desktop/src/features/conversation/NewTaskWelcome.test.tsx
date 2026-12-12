// Boundary: Renderer tests for the new-task welcome surface.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NewTaskWelcome, WELCOME_STARTERS } from "./NewTaskWelcome";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("NewTaskWelcome", () => {
  it("offers editable task starters and a Meeting Minutes route", () => {
    const onStarter = vi.fn();
    const onMeeting = vi.fn();
    render(
      <NewTaskWelcome
        contextCount={28}
        onMeeting={onMeeting}
        onStarter={onStarter}
        projectName="纵慧芯光"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /行业研究报告/ }));
    fireEvent.click(screen.getByRole("button", { name: /公司研究报告/ }));
    fireEvent.click(screen.getByRole("button", { name: /尽调材料审阅/ }));
    fireEvent.click(screen.getByRole("button", { name: /会议纪要/ }));

    expect(
      screen.getByRole("heading", { name: "今天让我帮你做点什么？" }),
    ).toBeVisible();
    expect(onStarter).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "market-research-report" }),
    );
    expect(onStarter).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "company-research-report" }),
    );
    expect(onStarter).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "due_diligence_report" }),
    );
    expect(onMeeting).toHaveBeenCalledOnce();
    expect(screen.getByText("纵慧芯光").parentElement).toHaveTextContent(
      "纵慧芯光 · 28 份已载入资料",
    );
    for (const title of ["制作 PPT", "数据分析", "撰写文档"]) {
      fireEvent.click(screen.getByRole("button", { name: title }));
      expect(onStarter).toHaveBeenLastCalledWith(
        expect.objectContaining({ title, prompt: expect.any(String) }),
      );
    }
    expect(screen.queryByText(/推理强度/)).not.toBeInTheDocument();
  });

  it("omits the redundant temporary-task context summary", () => {
    render(
      <NewTaskWelcome
        contextCount={0}
        onMeeting={vi.fn()}
        onStarter={vi.fn()}
        projectName={null}
      />,
    );

    expect(screen.queryByText(/本轮不读取项目资料/)).not.toBeInTheDocument();
    expect(screen.queryByText("临时任务")).not.toBeInTheDocument();
  });
});

describe("feature carousel", () => {
  const show = () => {
    const onStarter = vi.fn();
    const view = render(
      <NewTaskWelcome
        contextCount={0}
        onMeeting={vi.fn()}
        onStarter={onStarter}
        projectName={null}
      />,
    );
    return { ...view, onStarter };
  };
  it("cycles both directions and uses the displayed example as an editable starter", () => {
    const { onStarter } = show();
    fireEvent.click(screen.getByRole("button", { name: "上一个功能" }));
    expect(
      screen.getByRole("button", { name: "查看材料审阅" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "下一个功能" }));
    expect(
      screen.getByRole("button", { name: "查看深度研究" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "查看演示创作" }));
    fireEvent.click(screen.getByRole("button", { name: "试试制作 PPT" }));
    expect(onStarter).toHaveBeenCalledExactlyOnceWith(
      WELCOME_STARTERS.find((starter) => starter.id === "slides"),
    );
  });
  it("rotates automatically, pauses during interaction and releases its timer on unmount", () => {
    vi.useFakeTimers();
    const { unmount } = show();
    const carousel = screen.getByRole("region", { name: "探索 Cata 的能力" });
    act(() => vi.advanceTimersByTime(7000));
    expect(
      screen.getByRole("button", { name: "查看演示创作" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.mouseEnter(carousel);
    act(() => vi.advanceTimersByTime(14000));
    expect(
      screen.getByRole("button", { name: "查看演示创作" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.mouseLeave(carousel);
    fireEvent.focus(screen.getByRole("button", { name: "下一个功能" }));
    act(() => vi.advanceTimersByTime(14000));
    expect(
      screen.getByRole("button", { name: "查看演示创作" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.blur(screen.getByRole("button", { name: "下一个功能" }), {
      relatedTarget: document.body,
    });
    fireEvent.click(screen.getByRole("button", { name: "暂停功能轮播" }));
    act(() => vi.advanceTimersByTime(14000));
    expect(
      screen.getByRole("button", { name: "查看演示创作" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "播放功能轮播" }));
    act(() => vi.advanceTimersByTime(7000));
    expect(
      screen.getByRole("button", { name: "查看数据分析" }),
    ).toHaveAttribute("aria-pressed", "true");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("respects reduced motion while allowing manual browsing", () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    show();
    act(() => vi.advanceTimersByTime(21000));
    expect(
      screen.getByRole("button", { name: "查看深度研究" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.queryByRole("button", { name: "暂停功能轮播" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下一个功能" }));
    expect(
      screen.getByRole("button", { name: "查看演示创作" }),
    ).toHaveAttribute("aria-pressed", "true");
  });
});
