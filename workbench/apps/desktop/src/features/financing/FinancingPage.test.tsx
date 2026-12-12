import { cleanup, act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FinancingPage, financingAmount, financingPrompt } from "./FinancingPage";
import { financingRecord as row, financingPage as page } from "./financing.test-fixtures";
import type { FinancingPage as Page } from "../../local-backend/selected-channel/home/financing";

afterEach(cleanup);
describe("financing workspace", () => {
  it("loads only when active and submits real filters, pages and company-scoped history", async () => {
    const query = vi.fn().mockResolvedValueOnce(page([row], "cursor-2"))
      .mockResolvedValueOnce(page([{ ...row, id: "b".repeat(64), company: "另一公司" }]))
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(page([{ ...row, id: "c".repeat(64), round: "A轮" }]))
      .mockResolvedValueOnce(page());
    const props = { active: false, readOnly: false, query, onResearch: vi.fn() };
    const view = render(<FinancingPage {...props} />);
    expect(query).not.toHaveBeenCalled();
    view.rerender(<FinancingPage {...props} active />);
    await screen.findByRole("button", { name: "查看示例半导体融资详情" });
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByRole("button", { name: "查看另一公司融资详情" });
    expect(query.mock.calls[1][0]).toEqual({ cursor: "cursor-2" });
    fireEvent.change(screen.getByLabelText("投资机构"), { target: { value: "产业基金" } });
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    await waitFor(() => expect(query).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByRole("button", { name: "查看另一公司融资详情" })).toBeNull());
    expect(query.mock.calls[2][0]).toEqual({ investor: "产业基金" });
    fireEvent.click(screen.getByRole("button", { name: "查看公司融资记录" }));
    await screen.findByText("A轮");
    expect(query.mock.calls[3][0]).toEqual({ companyId: row.companyId });
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    await waitFor(() => expect(query).toHaveBeenCalledTimes(5));
    expect(query.mock.calls[4][0]).toEqual({});
  });
  it("preserves context and prevents duplicate research while surfacing failures", async () => {
    let reject!: (reason: Error) => void;
    const research = vi.fn(() => new Promise<void>((_, no) => { reject = no; }));
    render(<FinancingPage active readOnly={false} query={vi.fn(async () => page())} onResearch={research} />);
    const button = await screen.findByRole("button", { name: /基于此新建任务/ });
    fireEvent.click(button); fireEvent.click(button);
    expect(research).toHaveBeenCalledTimes(1);
    expect(research.mock.calls[0]).toEqual([financingPrompt(row)]);
    await act(async () => reject(new Error("failed")));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.getByRole("button", { name: /基于此新建任务/ })).toBeEnabled();
  });
  it("does not display offline errors as an empty query and can retry", async () => {
    const query = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page());
    render(<FinancingPage active readOnly={false} query={query} onResearch={vi.fn()} />);
    await screen.findByRole("alert");
    expect(screen.queryByText("当前条件下未找到融资记录")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("button", { name: "查看示例半导体融资详情" });
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("aborts and discards stale data when hidden, then retries on activation", async () => {
    let resolve!: (page: Page) => void;
    const query = vi.fn().mockImplementationOnce(() => new Promise<Page>(yes => { resolve = yes; })).mockResolvedValueOnce(page());
    const props = { active: true, readOnly: false, query, onResearch: vi.fn() };
    const view = render(<FinancingPage {...props} />);
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    view.rerender(<FinancingPage {...props} active={false} />);
    expect(query.mock.calls[0][1].aborted).toBe(true);
    await act(async () => resolve(page([{ ...row, company: "过期结果" }])));
    expect(screen.queryByText("过期结果")).toBeNull();
    view.rerender(<FinancingPage {...props} />);
    await screen.findByRole("button", { name: "查看示例半导体融资详情" });
  });
  it("preserves undisclosed text and currency without inferring valuation", () => {
    expect(financingAmount(row)).toBe("3亿 人民币");
    expect(financingAmount({ ...row, amount: "数亿元", currency: "美元" })).toBe("数亿元 美元");
    expect(financingAmount({ ...row, amount: null })).toBe("未提供金额");
    expect(financingPrompt(row)).toContain("数据源未提供");
  });
});
