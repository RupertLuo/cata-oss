// UI regression: article links use the existing native reader, without external navigation.
// Synthetic sources and a mocked native surface; no network or user data.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FeedSourceReader } from "./FeedSourceReader";
import { FeedDetail } from "./FeedDetail";
import { sampleEvent } from "./home-feed.test-fixtures";
vi.mock("../../platform/NativeWebviewSurface", () => ({ NativeWebviewSurface: (props: Record<string, unknown>) => <div aria-label="信息源原文" data-props={JSON.stringify(props)} /> }));
afterEach(cleanup);
it.each(["rss", "wechat"] as const)("uses the existing %s reader partition and supports reload and return", kind => {
 const source={...sampleEvent().sources[0],kind}; const onBack=vi.fn();
 const view=render(<FeedSourceReader source={source} active onBack={onBack} />);
 const props=()=>JSON.parse(screen.getByLabelText("信息源原文").getAttribute("data-props")!);
 expect(props()).toMatchObject({owner:`selected-channel-${kind}`,url:source.url,active:true,reloadToken:0});
 fireEvent.click(screen.getByRole("button",{name:"重新加载"}));expect(props().reloadToken).toBe(1);
 view.rerender(<FeedSourceReader source={source} active={false} onBack={onBack} />);expect(props().active).toBe(false);
 fireEvent.click(screen.getByRole("button",{name:"返回聚合内容"}));expect(onBack).toHaveBeenCalledOnce();
});
it("blocks unsafe original URLs before creating a native browser",()=>{
 render(<FeedSourceReader source={{...sampleEvent().sources[0],url:"javascript:alert(1)"}} active onBack={vi.fn()} />);
 expect(screen.getByRole("alert")).toHaveTextContent("原文地址不可用");expect(screen.queryByLabelText("信息源原文")).toBeNull();
});
it("routes source clicks to the in-app reader and keeps evidence anchors in the detail",()=>{
 const event=sampleEvent(),onOpenSource=vi.fn();
 render(<FeedDetail event={event} onOpenSource={onOpenSource} saved={false} busy={false} onBack={vi.fn()} onSave={vi.fn()} onTodo={vi.fn()} onResearch={vi.fn()} />);
 const link=document.getElementById("home-source-0")!;
 expect(link).not.toHaveAttribute("target","_blank");expect(fireEvent.click(link)).toBe(false);
 expect(onOpenSource).toHaveBeenCalledWith(event.sources[0]);
 expect(screen.getAllByRole("link",{name:"来源 1：产业观察（样例）"})[0]).toHaveAttribute("href","#home-source-0");
});
