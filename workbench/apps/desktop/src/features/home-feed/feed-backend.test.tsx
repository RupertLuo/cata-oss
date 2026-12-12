import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { decodeHomeFeed, type HomeFeedResource } from "../../local-backend/selected-channel/home/feed";
import type { HomeChannelActions } from "../../state/selected-channel/home/binding";
import { sampleEvent } from "./home-feed.test-fixtures";
import { useVisibleFeedMedia } from "./useVisibleFeedMedia";
import { useHomeFeed } from "./useHomeFeed";
import { FlashCarousel } from "./FlashCarousel";
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
function resource(): HomeFeedResource { return { revision: 1, events: [sampleEvent()], status: "ready", failure: null, updatedAtMs: 1, sourceWarnings: [], flash: { items: [], updatedAtMs: null, failure: null } }; }
function actions(readFeed: HomeChannelActions["readFeed"]): HomeChannelActions {
  return { readFeed, delete: vi.fn(), guideTurn: vi.fn(), load: vi.fn(), newDraft: vi.fn(), rename: vi.fn(), rerun: vi.fn(), select: vi.fn(), start: vi.fn(), startSideConversation: vi.fn(), startSideTurn: vi.fn(), startTurn: vi.fn() };
}
// Regression: 0.2.18 rejected the entire feed once retained stories exceeded 2,000.
// Synthetic unique sources exercise the real decoder; no customer database is used.
it.each([272, 2000, 2001, 2176])("accepts %i shared and retained events without losing the homepage", count => {
  const value = resource();
  value.events = Array.from({ length: count }, (_, i) => ({
    ...sampleEvent(), id: `shared-${i}`, analysis: null,
    sources: [{ ...sampleEvent().sources[0], id: `article-${i}` }],
  }));
  expect(decodeHomeFeed(value).events).toHaveLength(count);
  value.events.at(-1)!.sources[0].url = "javascript:alert(1)";
  expect(() => decodeHomeFeed(value)).toThrow();
});
it("rejects invented evidence, duplicate sources and unsafe links", () => {
  expect(decodeHomeFeed(resource()).events).toHaveLength(1);
  const invalid = resource(); invalid.events[0].analysis!.facts[0].sourceIds = ["rss:invented"];
  expect(() => decodeHomeFeed(invalid)).toThrow();
  const duplicate = resource(); duplicate.events.push({ ...duplicate.events[0], id: "another" });
  expect(() => decodeHomeFeed(duplicate)).toThrow();
  const unsafeImage = resource(); unsafeImage.events[0].sources[0].imageUrl = "javascript:alert(1)";
  expect(() => decodeHomeFeed(unsafeImage)).toThrow();
  const unsafe = resource(); unsafe.flash.items = [{ ...sampleEvent().sources[0], kind: "flash", url: "javascript:alert(1)" }];
  expect(() => decodeHomeFeed(unsafe)).toThrow();
});
it("discards old account responses and stops polling when hidden", async () => {
  vi.useFakeTimers(); let resolveOld!: (value: HomeFeedResource) => void;
  const oldRead = vi.fn(() => new Promise<HomeFeedResource>(resolve => { resolveOld = resolve; }));
  const oldActions = actions(oldRead); const newRead = vi.fn(async () => ({ ...resource(), events: [] })); const newActions = actions(newRead);
  const { result, rerender } = renderHook(({ owner, commands, active }) => useHomeFeed(commands, owner, active), { initialProps: { owner: "alice", commands: oldActions, active: true } });
  rerender({ owner: "bob", commands: newActions, active: true });
  await act(async () => { await Promise.resolve(); resolveOld(resource()); });
  expect(result.current.feed?.events).toEqual([]);
  rerender({ owner: "bob", commands: newActions, active: false });
  const count = newRead.mock.calls.length; await act(async () => { vi.advanceTimersByTime(20000); });
  expect(newRead).toHaveBeenCalledTimes(count);
});
it("retains additional story coverage while validating the bounded analyzed evidence subset", () => {
  const value=resource();
  const event=value.events[0];
  for(let i=0;i<30;i++) event.sources.push({...event.sources[0],id:`extra-${i}`});
  expect(decodeHomeFeed(value).events[0].sources).toHaveLength(32);
  event.analysis!.sourceIds.push("rss:foreign");
  expect(()=>decodeHomeFeed(value)).toThrow();
});
it("stages new events and heat changes until explicitly applied while flash stays live", async () => {
  vi.useFakeTimers();
  let latest=resource();
  const commands=actions(vi.fn(async()=>latest));
  const {result}=renderHook(()=>useHomeFeed(commands,"alice",true));
  await act(async()=>{await Promise.resolve();});
  const old=result.current.feed!.events[0];
  latest={...resource(),revision:2,events:[{...sampleEvent(),id:"new-event",heat:99}],flash:{items:[],updatedAtMs:200,failure:null}};
  await act(async()=>{vi.advanceTimersByTime(30000);await Promise.resolve();});
  expect(result.current.feed!.events[0]).toEqual(old);
  expect(result.current.feed!.flash.updatedAtMs).toBe(200);
  expect(result.current.hasUpdates).toBe(true);
  expect(result.current.latestFeed?.events[0].id).toBe("new-event");
  expect(result.current.newCount).toBe(1);
  act(()=>result.current.applyUpdates());
  expect(result.current.feed!.events[0].id).toBe("new-event");
  expect(result.current.feed!.events[0].heat).toBe(99);
  expect(result.current.hasUpdates).toBe(false);
});
it("rotates flash items and supports pause and resume", async () => {
  vi.useFakeTimers();
  const flash = { items: ["第一条", "第二条"].map((title, i) => ({ ...sampleEvent().sources[0], id: String(i), kind: "flash" as const, title, summary: title })), updatedAtMs: 1, failure: null };
  render(<FlashCarousel flash={flash} active />);
  expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("第一条");
  await act(async () => { vi.advanceTimersByTime(8000); });
  expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("第二条");
  fireEvent.click(screen.getByRole("button", { name: "暂停快讯轮播" }));
  await act(async () => { vi.advanceTimersByTime(13000); });
  expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("第二条");
  fireEvent.click(screen.getByRole("button", { name: "继续快讯轮播" }));
  await act(async () => { vi.advanceTimersByTime(8000); });
  expect(document.querySelector(".home-live-story.is-current a")).toHaveTextContent("第一条");
});

it("validates historical evidence independently while allowing overlap with current events",()=>{
  const value={...resource(),history:[{event:sampleEvent(),viewedAt:10}]};
  expect(decodeHomeFeed(value).history?.[0].event.id).toBe(sampleEvent().id);
  value.history[0].event.analysis!.facts[0].sourceIds=["rss:invented"];
  expect(()=>decodeHomeFeed(value)).toThrow();
});

it("keeps saved collections independent of current recommendations and historical overlap",()=>{
  const event=sampleEvent();
  const value={...resource(),events:[],savedCollections:[{event,savedAt:20}]};
  const decoded=decodeHomeFeed(value);
  expect(decoded.savedCollections?.[0].event.sources).toEqual(event.sources.map(s=>({...s,imageUrl:s.imageUrl??null})));
  expect(decoded.savedCollections?.[0].event.analysis).toEqual(event.analysis);
  value.savedCollections[0].event.analysis!.facts[0].sourceIds=["rss:invented"];
  expect(()=>decodeHomeFeed(value)).toThrow();
});
it("reports a failed collection save instead of reporting success",async()=>{
  const commands={...actions(vi.fn(async()=>resource())),feedbackFeed:vi.fn(async()=>{throw new Error("storage unavailable");})};
  const {result}=renderHook(()=>useHomeFeed(commands,"alice",false));
  let saved:unknown;
  await act(async()=>{saved=await result.current.feedback("sample-chip","save");});
  expect(saved).toBe(false);
  expect(result.current.error).toBeInstanceOf(Error);
});

 it("queues saves and prevents polling from swallowing a mutation acknowledgement", async () => {
  vi.useFakeTimers();
  let finish!: (value: HomeFeedResource) => void;
  const read = vi.fn(async () => resource());
  const commands = {...actions(read), feedbackFeed: vi.fn(() => new Promise<HomeFeedResource>(resolve => { finish = resolve; }))};
  const {result} = renderHook(() => useHomeFeed(commands, "alice", true));
  await act(async () => { await Promise.resolve(); });
  let save!: Promise<unknown>;
  await act(async () => { save = result.current.feedback("event", "save"); await Promise.resolve(); });
  await act(async () => { vi.advanceTimersByTime(30000); await Promise.resolve(); });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => { finish(resource()); expect(await save).toBe(true); });
 });
it("stages summarized single-source stories instead of replacing the visible feed", async () => {
  vi.useFakeTimers();
  const first = resource(); first.events[0] = {...first.events[0], analysis: null, sources: [first.events[0].sources[0]], summary: "已经完成的摘要"};
  let latest = first;
  const commands = actions(vi.fn(async () => latest));
  const {result} = renderHook(() => useHomeFeed(commands, "alice", true));
  await act(async () => { await Promise.resolve(); });
  latest = {...resource(), events: [{...first.events[0], id: "new-single"}]};
  await act(async () => { vi.advanceTimersByTime(30000); await Promise.resolve(); });
  expect(result.current.feed?.events[0].id).toBe(first.events[0].id);
  expect(result.current.newCount).toBe(1);
});

it("applies the latest recommendation when returning home after leaving", async () => {
  let latest=resource();
  const commands=actions(vi.fn(async()=>latest));
  const {result,rerender}=renderHook(({active})=>useHomeFeed(commands,"alice",active),{initialProps:{active:true}});
  await act(async()=>{await Promise.resolve();});
  rerender({active:false});
  latest={...resource(),revision:2,events:[{...sampleEvent(),id:"today-event"}]};
  rerender({active:true});
  await act(async()=>{await Promise.resolve();});
  expect(result.current.feed?.events[0].id).toBe("today-event");
  expect(result.current.hasUpdates).toBe(false);
});

it("applies source photos live without staging an image-only update", async () => {
  vi.useFakeTimers();
  let latest = resource();
  const commands = actions(vi.fn(async () => latest));
  const { result } = renderHook(() => useHomeFeed(commands, "alice", true));
  await act(async () => { await Promise.resolve(); });
  latest = resource();
  latest.events[0].sources[0].imageUrl = "https://news.example/cover.jpg";
  await act(async () => { vi.advanceTimersByTime(30000); });
  expect(result.current.feed?.events[0].sources[0].imageUrl).toBe("https://news.example/cover.jpg");
  expect(result.current.hasUpdates).toBe(false);
});

it("merges only matching source photos while keeping changed stories pending", async () => {
  vi.useFakeTimers();
  const original = resource();
  let latest = original;
  const commands = actions(vi.fn(async () => latest));
  const { result } = renderHook(() => useHomeFeed(commands, "alice", true));
  await act(async () => { await Promise.resolve(); });
  latest = resource();
  latest.events[0].id = "merged-event";
  latest.events[0].title = "新标题";
  latest.events[0].sources[0].imageUrl = "https://news.example/new.jpg";
  latest.events[0].sources[1].url = "https://different.example/article";
  latest.events[0].sources[1].imageUrl = "https://different.example/photo.jpg";
  await act(async () => { vi.advanceTimersByTime(30000); });
  expect(result.current.feed?.events[0].title).toBe(original.events[0].title);
  expect(result.current.feed?.events[0].id).toBe(original.events[0].id);
  expect(result.current.feed?.events[0].sources[0].imageUrl).toBe("https://news.example/new.jpg");
  expect(result.current.feed?.events[0].sources[1].imageUrl).toBeFalsy();
  expect(result.current.hasUpdates).toBe(true);
  act(() => result.current.applyUpdates());
  expect(result.current.feed?.events[0].title).toBe("新标题");
});


it("prioritizes intersecting cards before prefetch and clears completed photos", async () => {
  vi.useFakeTimers();
  let observe!: IntersectionObserverCallback;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { observe = callback; }
    observe() {}
    disconnect = disconnect;
  });
  const pane = document.createElement("section");
  document.body.append(pane);
  pane.getBoundingClientRect = () => new DOMRect(0, 0, 800, 500);
  const values = ["ahead", "visible", "far"].map(id => ({ ...sampleEvent(), id }));
  const nodes = values.map((event, i) => {
    const node = document.createElement("article"); node.dataset.feedEventId = event.id;
    node.getBoundingClientRect = () => new DOMRect(0, [600, 100, 2000][i], 300, 200);
    pane.append(node); return node;
  });
  const ref = { current: pane };
  const prioritize = vi.fn(async () => {});
  const { rerender, unmount } = renderHook(({ events }) => useVisibleFeedMedia(ref, events, true, "alice", prioritize), { initialProps: { events: values } });
  act(() => observe(nodes.map((target, i) => ({ target, isIntersecting: i < 2, boundingClientRect: target.getBoundingClientRect(), intersectionRect: target.getBoundingClientRect(), intersectionRatio: i < 2 ? 1 : 0, rootBounds: pane.getBoundingClientRect(), time: 0 })), {} as IntersectionObserver));
  await act(async () => { vi.advanceTimersByTime(150); });
  expect(prioritize).toHaveBeenLastCalledWith(["visible", "ahead"]);
  const filled = values.map(event => ({ ...event, sources: event.sources.map(source => ({ ...source, imageUrl: "https://news.example/image.jpg" })) }));
  rerender({ events: filled });
  await act(async () => { vi.advanceTimersByTime(150); });
  expect(prioritize).toHaveBeenLastCalledWith([]);
  unmount(); const calls = prioritize.mock.calls.length;
  await act(async () => { vi.advanceTimersByTime(90000); });
  expect(prioritize).toHaveBeenCalledTimes(calls);
  expect(disconnect).toHaveBeenCalled();
  pane.remove();
});

it("keeps an unsave acknowledgement that arrives after leaving home", async () => {
  let finish!: (value: HomeFeedResource) => void;
  const commands = {...actions(vi.fn(async () => resource())), feedbackFeed: vi.fn(() => new Promise<HomeFeedResource>(resolve => { finish = resolve; }))};
  const {result, rerender} = renderHook(({active}) => useHomeFeed(commands, "alice", active), {initialProps: {active: true}});
  await act(async () => { await Promise.resolve(); });
  let unsave!: Promise<unknown>;
  await act(async () => { unsave = result.current.feedback("event", "unsave"); await Promise.resolve(); });
  rerender({active: false});
  await act(async () => { finish({...resource(), revision: 2}); expect(await unsave).toBe(true); });
  expect(result.current.latestFeed?.revision).toBe(2);
});
