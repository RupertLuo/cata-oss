import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FeedPreferences } from "./FeedPreferences";
import { FeedSync } from "./FeedSync";
import { FeedReading } from "./FeedReading";
import { sampleEvent } from "./home-feed.test-fixtures";
afterEach(()=>{cleanup();vi.useRealTimers();});
it("edits private rules without requests until explicit save",async()=>{
 const load=vi.fn(async(update?:import("../../local-backend/selected-channel/home/feed").FeedPreferences)=>update?{...update,revision:1}:{revision:0,interests:[],mutes:[]});const onSaved=vi.fn();
 render(<FeedPreferences load={load} onSaved={onSaved}/>);expect(load).not.toHaveBeenCalled();
 await act(async()=>fireEvent.click(screen.getByRole("button",{name:"推荐设置"})));
 fireEvent.click(screen.getByRole("button",{name:"内容屏蔽"}));
 fireEvent.change(screen.getByLabelText("屏蔽内容"),{target:{value:"娱乐八卦"}});fireEvent.click(screen.getByRole("button",{name:"添加屏蔽"}));
 expect(load).toHaveBeenCalledTimes(1);
 await act(async()=>fireEvent.click(screen.getByRole("button",{name:"保存并应用"})));
 expect(load.mock.calls[1][0]?.mutes[0]).toMatchObject({text:"娱乐八卦",semantic:false});expect(onSaved).toHaveBeenCalledOnce();
});
it("cloud transfer stays disabled and requires explicit confirmation after opting in",async()=>{
 const sync=vi.fn(async(action:string)=>({enabled:action!=="status",remoteRevision:0,savedCount:null,historyCount:null}));render(<FeedSync sync={sync} onRestored={vi.fn()}/>);
 await act(async()=>{});expect(sync).toHaveBeenCalledWith("status",null);expect(screen.queryByText("上传本机数据")).toBeNull();
 await act(async()=>fireEvent.click(screen.getByRole("checkbox")));fireEvent.click(screen.getByRole("button",{name:"上传本机数据"}));
 expect(sync).toHaveBeenCalledTimes(2);
 await act(async()=>fireEvent.click(screen.getByRole("button",{name:"确认上传"})));expect(sync).toHaveBeenLastCalledWith("upload",0);
});
it("reading uses the selected source only after an explicit user action",()=>{
 const onRead=vi.fn(); const event=sampleEvent();
 const view=render(<FeedReading event={event} onRead={onRead} busy={false}/>);
 expect(onRead).not.toHaveBeenCalled();
 fireEvent.change(screen.getByRole("combobox"),{target:{value:"wechat:sample-2"}});
 fireEvent.click(screen.getByRole("button",{name:"生成速读"}));
 expect(onRead).toHaveBeenCalledExactlyOnceWith(event.sources[1]);
 view.rerender(<FeedReading event={event} onRead={onRead} busy/>);
 expect(screen.getByRole("button",{name:"生成速读"})).toBeDisabled();
});
