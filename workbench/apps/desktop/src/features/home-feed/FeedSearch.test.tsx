import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FeedSearch } from "./FeedSearch";
import { sampleEvent } from "./home-feed.test-fixtures";
afterEach(cleanup);
it("only submits on explicit search and discards a cleared pending result", async () => {
 let resolve!: (value: {events: ReturnType<typeof sampleEvent>[]; semantic: boolean}) => void;
 const search = vi.fn(() => new Promise<{events: ReturnType<typeof sampleEvent>[]; semantic: boolean}>(r => {resolve=r;}));
 const result = vi.fn(); render(<FeedSearch owner="alice" search={search} onResults={result}/>);
 fireEvent.change(screen.getByRole("textbox"), {target:{value:"折叠手机"}});
 expect(search).not.toHaveBeenCalled();
 fireEvent.submit(screen.getByRole("search")); expect(search).toHaveBeenCalledTimes(1);
 fireEvent.click(screen.getByRole("button",{name:"清除搜索"}));
 await act(async()=>resolve({events:[sampleEvent()],semantic:true}));
 expect(result).toHaveBeenCalledTimes(1); expect(result).toHaveBeenCalledWith(null, "");
});
it("labels keyword fallback and displays results", async()=>{
 const result=vi.fn(); const event=sampleEvent(); render(<FeedSearch owner="alice" search={async()=>({events:[event],semantic:false})} onResults={result}/>);
 fireEvent.change(screen.getByRole("textbox"),{target:{value:"芯片"}});
 await act(async()=>fireEvent.submit(screen.getByRole("search")));
 expect(screen.getByRole("status")).toHaveTextContent("关键词匹配，语义搜索暂不可用");
 expect(result).toHaveBeenCalledWith([event], "芯片");
});

it("restores the submitted query after returning from a detail so results can be cleared",()=>{
 const results=vi.fn();render(<FeedSearch owner="alice" initialQuery="苹果" search={vi.fn()} onResults={results}/>);
 expect(screen.getByRole("textbox")).toHaveValue("苹果");
 fireEvent.click(screen.getByRole("button",{name:"清除搜索"}));
 expect(results).toHaveBeenCalledWith(null, "");
});

it("Escape closes search, restores the feed and ignores a late response",async()=>{
 let finish!: (value:{events:ReturnType<typeof sampleEvent>[];semantic:boolean})=>void;
 const search=vi.fn(()=>new Promise<{events:ReturnType<typeof sampleEvent>[];semantic:boolean}>(r=>{finish=r;}));
 const results=vi.fn();const close=vi.fn();
 render(<FeedSearch owner="alice" autoFocus search={search} onResults={results} onClose={close}/>);
 expect(screen.getByRole("textbox")).toHaveFocus();
 fireEvent.change(screen.getByRole("textbox"),{target:{value:"算力"}});
 fireEvent.submit(screen.getByRole("search"));
 fireEvent.keyDown(screen.getByRole("search"),{key:"Escape"});
 expect(close).toHaveBeenCalledOnce();expect(results).toHaveBeenCalledWith(null,"");
 await act(async()=>finish({events:[sampleEvent()],semantic:true}));
 expect(results).toHaveBeenCalledTimes(1);
});
