import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FlashCarousel } from "./FlashCarousel";
import { HomeTodoPanel, newFeedTodo } from "./HomeTodoPanel";
import { sampleEvent } from "./home-feed.test-fixtures";
import type { TodoCommands } from "../todos/useTodoResource";
import type { TodoListResource } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
const flash = { items: Array.from({length:8},(_,i)=>({...sampleEvent().sources[0], id:`news-${i}`, kind:"flash" as const, title:`消息${i}`, summary:`消息${i}`})), updatedAtMs:1, failure:null };
afterEach(()=>{cleanup();vi.useRealTimers();vi.restoreAllMocks();});
// Home AI creation regression: isolated mock commands prove request routing, returned
// tasks, busy state and retry. Does not exercise the real model or persistence.
// Run: pnpm --dir apps/desktop exec vitest run src/features/home-feed/HomeRail.test.tsx -t 'home AI'
it("home AI reports an updated task instead of claiming nothing was added", async () => {
 const existing = {...newFeedTodo("讨论龙旗基金的日程表"), updatedAt:"2026-09-19T00:00:00.000Z"};
 const commands: TodoCommands = {
  readTodos: vi.fn(async () => ({revision:1,items:[existing]})),
  updateTodos: vi.fn(),
  aiCreateTodos: vi.fn(async () => ({revision:2,items:[{...existing,startAt:"2026-09-21T01:00:00.000Z",updatedAt:"2026-09-20T00:00:00.000Z"}]})),
 };
 render(<HomeTodoPanel commands={commands} onCountChange={vi.fn()} />);
 await screen.findByText(existing.title);
 fireEvent.click(screen.getByRole("button",{name:"添加待办"}));
 fireEvent.change(screen.getByRole("textbox",{name:"新待办内容"}),{target:{value:"龙旗基金那个定在明天九点"}});
 await act(async () => { fireEvent.submit(screen.getByRole("textbox").closest("form")!); });
 expect(await screen.findByText("已更新 1 项待办")).toBeVisible();
});

it("home AI creates separate structured tasks from natural language", async () => {
 const existing = newFeedTodo("已有任务");
 const created = [newFeedTodo("录视频"), {...newFeedTodo("准备美签材料"), dueAt:"2026-09-14T10:00:00Z"}];
 let finish!: (value: TodoListResource) => void;
 const commands: TodoCommands = {
  readTodos: vi.fn(async () => ({revision:7,items:[existing]})),
  updateTodos: vi.fn(),
  aiCreateTodos: vi.fn(() => new Promise<TodoListResource>(resolve => { finish = resolve; })),
 };
 const onCountChange = vi.fn();
 render(<HomeTodoPanel commands={commands} onCountChange={onCountChange} />);
 await screen.findByText(existing.title);
 fireEvent.click(screen.getByRole("button",{name:"添加待办"}));
 fireEvent.change(screen.getByRole("textbox",{name:"新待办内容"}),{target:{value:" 明天录视频，还有准备美签材料 "}});
 await act(async () => { fireEvent.submit(screen.getByRole("textbox").closest("form")!); });
 expect(commands.aiCreateTodos).toHaveBeenCalledWith({
  expectedRevision:7,text:"明天录视频，还有准备美签材料",imageDataUrl:null,
  now:expect.any(String),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
 });
 expect(screen.getByRole("textbox")).toBeDisabled();
 expect(screen.getByRole("button",{name:"正在识别…"})).toBeDisabled();
 await act(async () => { fireEvent.submit(screen.getByRole("textbox").closest("form")!); });
 expect(commands.aiCreateTodos).toHaveBeenCalledTimes(1);
 await act(async () => { finish({revision:8,items:[existing,...created]}); });
 expect(screen.getByText("录视频")).toBeVisible();
 expect(screen.getByText("准备美签材料")).toBeVisible();
 expect(screen.getByText("已添加 2 项待办")).toBeVisible();
 expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
 expect(onCountChange).toHaveBeenLastCalledWith(3);
 expect(commands.updateTodos).not.toHaveBeenCalled();
});

it("home AI preserves the draft after failure and retries with a refreshed revision", async () => {
 const created = newFeedTodo("录视频");
 const commands: TodoCommands = {
  readTodos: vi.fn().mockResolvedValueOnce({revision:1,items:[]}).mockResolvedValue({revision:2,items:[]}),
  updateTodos: vi.fn(),
  aiCreateTodos: vi.fn()
   .mockRejectedValueOnce(new LocalApiError(409,{code:"todo_revision_conflict",message:"conflict"}))
   .mockResolvedValue({revision:3,items:[created]}),
 };
 render(<HomeTodoPanel commands={commands} onCountChange={vi.fn()} />);
 await screen.findByText("暂无待办，留点时间给阅读");
 fireEvent.click(screen.getByRole("button",{name:"添加待办"}));
 fireEvent.change(screen.getByRole("textbox"),{target:{value:"明天录视频"}});
 await act(async () => { fireEvent.submit(screen.getByRole("textbox").closest("form")!); });
 expect(screen.getByRole("textbox")).toHaveValue("明天录视频");
 expect(screen.getByRole("textbox")).toBeEnabled();
 expect(screen.getByText("待办已更新，请重试添加。")).toBeVisible();
 await act(async () => { fireEvent.submit(screen.getByRole("textbox").closest("form")!); });
 expect(commands.aiCreateTodos).toHaveBeenLastCalledWith(expect.objectContaining({expectedRevision:2}));
 expect(screen.getByText(created.title)).toBeVisible();
 expect(commands.updateTodos).not.toHaveBeenCalled();
});
it("keeps cycling through frequent parent refreshes and supports manual navigation back to latest",async()=>{
 vi.useFakeTimers();const {rerender}=render(<FlashCarousel flash={flash} active />);
 await act(async()=>{vi.advanceTimersByTime(5000);});
 rerender(<FlashCarousel flash={{...flash,items:[...flash.items]}} active />);
 await act(async()=>{vi.advanceTimersByTime(3000);});
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("消息1");
 fireEvent.click(screen.getByRole("button",{name:"较早快讯"}));
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("消息5");
 expect(screen.getByRole("button",{name:"较早快讯"})).toBeDisabled();
 fireEvent.click(screen.getByRole("button",{name:"回到最新"}));
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("消息0");
});
it("keeps the current story stable when new items arrive while reading",async()=>{
 vi.useFakeTimers();const {rerender}=render(<FlashCarousel flash={flash} active />);
 fireEvent.mouseEnter(screen.getByRole("region",{name:"7×24 快讯"}));
 rerender(<FlashCarousel flash={{...flash,items:[{...flash.items[0],id:"new",summary:"新到消息"},...flash.items]}} active />);
 await act(async()=>{vi.advanceTimersByTime(24000);});
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("消息0");
 fireEvent.click(screen.getByRole("button",{name:"回到最新"}));
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("新到消息");
});
it("expands a long message in place and pauses rotation",async()=>{
 vi.useFakeTimers();render(<FlashCarousel flash={{...flash,items:[{...flash.items[0],summary:"【标题】"+"这是一段完整的快讯内容。".repeat(20)},...flash.items.slice(1)]}} active />);
 fireEvent.click(screen.getByRole("button",{name:"展开全文"}));
 await act(async()=>{vi.advanceTimersByTime(24000);});
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("标题");
 expect(screen.getByRole("button",{name:"收起"})).toHaveAttribute("aria-expanded","true");
});
it("does not complete a task when its title is clicked; checkbox uses durable save",async()=>{
 const todo=newFeedTodo("研究算力产业");
 const commands:TodoCommands={readTodos:vi.fn(async()=>({revision:1,items:[todo]})),updateTodos:vi.fn(async r=>({revision:2,items:r.items})),aiCreateTodos:vi.fn()};
 render(<HomeTodoPanel commands={commands} onCountChange={vi.fn()} />);
 fireEvent.click(await screen.findByText(todo.title));expect(commands.updateTodos).not.toHaveBeenCalled();
 await act(async()=>{fireEvent.click(screen.getByRole("checkbox",{name:`完成：${todo.title}`}));});
 expect(commands.updateTodos).toHaveBeenCalledWith(expect.objectContaining({items:[expect.objectContaining({id:todo.id,completed:true})]}));
 expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
});

// Kept-alive Home regression: mock commands control each read and save so the tests prove
// the reread on activation, the visible list during and after a failed reread, and queue order.
// Run: pnpm --dir apps/desktop exec vitest run src/features/home-feed/HomeRail.test.tsx -t 'active again'
it("rereads todos when the home panel becomes active again",async()=>{
 const first=newFeedTodo("研究算力产业"),added=newFeedTodo("准备评审");
 const commands:TodoCommands={readTodos:vi.fn().mockResolvedValueOnce({revision:1,items:[first]}).mockResolvedValue({revision:2,items:[first,added]}),updateTodos:vi.fn(),aiCreateTodos:vi.fn()};
 const onCountChange=vi.fn();
 const view=render(<HomeTodoPanel active commands={commands} onCountChange={onCountChange} />);
 await screen.findByText(first.title);
 view.rerender(<HomeTodoPanel active={false} commands={commands} onCountChange={onCountChange} />);
 expect(commands.readTodos).toHaveBeenCalledOnce();
 view.rerender(<HomeTodoPanel active commands={commands} onCountChange={onCountChange} />);
 expect(await screen.findByText(added.title)).toBeInTheDocument();
 expect(screen.getByText(first.title)).toBeInTheDocument();
 expect(commands.readTodos).toHaveBeenCalledTimes(2);
 expect(onCountChange).toHaveBeenLastCalledWith(2);
});

it("keeps the current list while and after a failed reread when active again",async()=>{
 const todo=newFeedTodo("研究算力产业");let fail!:(error:Error)=>void;
 const commands:TodoCommands={readTodos:vi.fn().mockResolvedValueOnce({revision:1,items:[todo]}).mockImplementationOnce(()=>new Promise((_,reject)=>{fail=reject;})),updateTodos:vi.fn(),aiCreateTodos:vi.fn()};
 const view=render(<HomeTodoPanel active commands={commands} onCountChange={vi.fn()} />);
 await screen.findByText(todo.title);
 view.rerender(<HomeTodoPanel active={false} commands={commands} onCountChange={vi.fn()} />);
 view.rerender(<HomeTodoPanel active commands={commands} onCountChange={vi.fn()} />);
 await vi.waitFor(()=>expect(commands.readTodos).toHaveBeenCalledTimes(2));
 expect(screen.getByText(todo.title)).toBeInTheDocument();expect(screen.queryByText("正在读取待办…")).not.toBeInTheDocument();
 await act(async()=>{fail(new Error("offline"));});
 expect(screen.getByText(todo.title)).toBeInTheDocument();expect(screen.queryByText("待办暂时无法加载，请重试。")).not.toBeInTheDocument();
});
it("queues the reread behind an unfinished save when active again",async()=>{
 const todo=newFeedTodo("研究算力产业");let finish!:(value:TodoListResource)=>void;
 const commands:TodoCommands={readTodos:vi.fn().mockResolvedValueOnce({revision:1,items:[todo]}).mockResolvedValue({revision:2,items:[]}),updateTodos:vi.fn(()=>new Promise<TodoListResource>(resolve=>{finish=resolve;})),aiCreateTodos:vi.fn()};
 const view=render(<HomeTodoPanel active commands={commands} onCountChange={vi.fn()} />);
 fireEvent.click(await screen.findByRole("checkbox",{name:`完成：${todo.title}`}));
 await vi.waitFor(()=>expect(commands.updateTodos).toHaveBeenCalledOnce());
 view.rerender(<HomeTodoPanel active={false} commands={commands} onCountChange={vi.fn()} />);
 view.rerender(<HomeTodoPanel active commands={commands} onCountChange={vi.fn()} />);
 await act(async()=>{await Promise.resolve();});
 expect(commands.readTodos).toHaveBeenCalledOnce();
 await act(async()=>{finish({revision:2,items:[]});});
 await vi.waitFor(()=>expect(commands.readTodos).toHaveBeenCalledTimes(2));
});

it("stops rotation while the document is hidden and resumes when visible",async()=>{
 vi.useFakeTimers();const hidden=vi.spyOn(document,"hidden","get").mockReturnValue(false);
 render(<FlashCarousel flash={flash} active />);
 hidden.mockReturnValue(true);fireEvent(document,new Event("visibilitychange"));
 await act(async()=>{vi.advanceTimersByTime(24000);});
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("消息0");
 hidden.mockReturnValue(false);fireEvent(document,new Event("visibilitychange"));
 await act(async()=>{vi.advanceTimersByTime(8000);});
 expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("消息1");
});

it("fills the timeline with all available messages instead of a fixed four-item page",()=>{
 render(<FlashCarousel flash={flash} active={false} />);
 expect(screen.getAllByRole("link")).toHaveLength(8);
 expect(screen.getByText("消息7")).toBeVisible();
});

it("returns to the top after manually scrolling the continuous timeline",()=>{
 render(<FlashCarousel flash={flash} active={false} />);
 const timeline=screen.getByRole("generic",{name:"快讯时间轴"});
 timeline.scrollTop=300;fireEvent.scroll(timeline);
 expect(screen.getByRole("button",{name:"回到最新"})).toBeEnabled();
 fireEvent.click(screen.getByRole("button",{name:"回到最新"}));
 expect(timeline.scrollTop).toBe(0);
 expect(screen.getByRole("button",{name:"回到最新"})).toBeDisabled();
});
