// Regression: slow PPT imports preserve current edits, block premature submission, and
// release results from abandoned pages. Native transfer and Backend leases are tested elsewhere.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { PptProFile } from "../../local-backend/ppt-pro/contracts";
import { PptProFeature } from "./PptProFeature";
import { PptProIntakePage } from "./PptProIntakePage";
import { DEFAULT_PPT_PRO_DRAFT, type PptProDraft } from "./ppt-pro-model";

afterEach(cleanup);
const resource = (name: string): PptProFile => ({ id: name, name, sha256: "a".repeat(64), sizeBytes: 1 });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function Intake({ load, submit = vi.fn(), release = vi.fn() }: {
  load: (files: File[]) => Promise<PptProFile[]>;
  submit?: (draft: PptProDraft) => Promise<void>;
  release?: (id: string) => void;
}) {
  const [draft, setDraft] = useState(DEFAULT_PPT_PRO_DRAFT);
  return <PptProIntakePage available draft={draft} errors={{}} templates={[]}
    onDraftChange={setDraft} onImportReferences={load} onPickReferences={() => load([])}
    onReleaseReference={release} onSubmit={(requirements) => submit({ ...draft, otherRequirements: requirements })} />;
}
const paste = (label: string, name: string) => fireEvent.paste(screen.getByRole("button", { name: label }), {
  clipboardData: { files: [new File(["data"], name)] },
});

it("waits for all pasted references and merges them into the latest edited draft", async () => {
  const first = deferred<PptProFile[]>(), second = deferred<PptProFile[]>();
  const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const submit = vi.fn(async () => undefined);
  render(<Intake load={load} submit={submit} />);
  fireEvent.change(screen.getByLabelText("其他要求"), { target: { value: "分析资料" } });
  paste("上传参考资料", "first.pdf");
  paste("上传参考资料", "second.pdf");
  fireEvent.click(screen.getByRole("button", { name: "行业与公司研究" }));
  expect(screen.getByLabelText("其他要求")).toBeEnabled();
  fireEvent.change(screen.getByLabelText("其他要求"), { target: { value: "导入时继续编辑" } });
  fireEvent.keyDown(screen.getByLabelText("其他要求"), { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  fireEvent.submit(screen.getByLabelText("其他要求").closest("form")!);
  expect(submit).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  await act(async () => second.resolve([resource("second.pdf")]));
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  await act(async () => first.resolve([resource("first.pdf")]));
  expect(screen.getByRole("button", { name: "行业与公司研究" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    scenario: "industryCompanyResearch", otherRequirements: "导入时继续编辑", referenceFiles: [resource("second.pdf"), resource("first.pdf")],
  })));
});

it("clears picker pending state on failure and releases late references after leaving intake", async () => {
  const first = deferred<PptProFile[]>(), second = deferred<PptProFile[]>();
  const release = vi.fn();
  const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const view = render(<Intake load={load} release={release} />);
  fireEvent.change(screen.getByLabelText("其他要求"), { target: { value: "分析资料" } });
  fireEvent.click(screen.getByRole("button", { name: "上传参考资料" }));
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  await act(async () => first.reject(new Error("unavailable")));
  expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
  paste("上传参考资料", "late.pdf");
  view.unmount();
  await act(async () => second.resolve([resource("late.pdf")]));
  expect(release).toHaveBeenCalledExactlyOnceWith("late.pdf");
});

it("blocks revision submission during source paste and releases a result from an abandoned revision", async () => {
  const pending = deferred<PptProFile[]>();
  const release = vi.fn(async () => undefined);
  const start = vi.fn(async () => undefined);
  render(<PptProFeature available onImportTemplate={vi.fn()} onListTemplates={async () => []}
    onRemoveTemplate={vi.fn()} onStartConversation={start} onReleaseFile={release}
    onImportReferences={() => pending.promise} />);
  fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/ }));
  fireEvent.change(screen.getByLabelText("修改要求"), { target: { value: "更新数据" } });
  paste("上传原始 PPT", "late.pptx");
  expect(screen.getByLabelText("修改要求")).toBeEnabled();
  fireEvent.change(screen.getByLabelText("修改要求"), { target: { value: "继续修改要求" } });
  fireEvent.keyDown(screen.getByLabelText("修改要求"), { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  fireEvent.submit(screen.getByLabelText("修改要求").closest("form")!);
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  await act(async () => pending.resolve([resource("late.pptx")]));
  expect(release).toHaveBeenCalledExactlyOnceWith("late.pptx");
  fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/ }));
  expect(screen.queryByText("late.pptx")).not.toBeInTheDocument();
  expect(screen.queryByText("正在添加文件，请稍候…")).not.toBeInTheDocument();
});


it("keeps the latest revision source selection when earlier imports finish last", async () => {
  const first = deferred<PptProFile[]>(), second = deferred<PptProFile[]>();
  const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const release = vi.fn(async () => undefined);
  const start = vi.fn(async () => undefined);
  render(<PptProFeature available onImportTemplate={vi.fn()} onListTemplates={async () => []}
    onRemoveTemplate={vi.fn()} onStartConversation={start} onReleaseFile={release}
    onImportReferences={load} />);
  fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/ }));
  fireEvent.change(screen.getByLabelText("修改要求"), { target: { value: "更新数据" } });
  paste("上传原始 PPT", "first.pptx");
  paste("上传原始 PPT", "second.pptx");
  await act(async () => second.resolve([resource("second.pptx")]));
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  await act(async () => first.resolve([resource("first.pptx")]));
  expect(screen.queryByText("first.pptx")).not.toBeInTheDocument();
  expect(release).toHaveBeenCalledExactlyOnceWith("first.pptx");
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({
    mode: "reviseExisting", sourcePptxFileId: "second.pptx",
  }), expect.anything()));
});

it.each(["paste", "drop"] as const)("routes %s on the intake text input into PPT references", async (method) => {
  const selected = resource("input.pdf");
  const load = vi.fn(async () => [selected]);
  const submit = vi.fn(async () => undefined);
  render(<Intake load={load} submit={submit} />);
  const input = screen.getByLabelText("其他要求");
  fireEvent.change(input, { target: { value: "使用参考资料" } });
  const file = new File(["pdf"], "input.pdf");
  fireEvent[method](input, { [method === "paste" ? "clipboardData" : "dataTransfer"]: {
    files: [file], types: ["Files"],
  } });
  await screen.findByText("input.pdf");
  expect(load).toHaveBeenCalledExactlyOnceWith([file]);
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ referenceFiles: [selected] })));
});

it.each(["paste", "drop"] as const)("routes %s on revision requirements into supplementary references", async (method) => {
  const load = vi.fn(async () => [resource("supplement.pdf")]);
  render(<PptProFeature available onImportTemplate={vi.fn()} onListTemplates={async () => []}
    onRemoveTemplate={vi.fn()} onStartConversation={vi.fn()} onReleaseFile={vi.fn(async () => undefined)}
    onImportReferences={load} />);
  fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/ }));
  const input = screen.getByLabelText("修改要求");
  const file = new File(["pdf"], "supplement.pdf");
  fireEvent[method](input, { [method === "paste" ? "clipboardData" : "dataTransfer"]: {
    files: [file], types: ["Files"],
  } });
  await screen.findByText("supplement.pdf");
  expect(load).toHaveBeenCalledExactlyOnceWith([file]);
});
