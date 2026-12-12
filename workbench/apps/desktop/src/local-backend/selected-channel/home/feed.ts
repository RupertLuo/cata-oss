import { decodeAnalysisBatch, type EventAnalysis } from "./feed-analysis";
export interface FeedSource { id: string; kind: "wechat" | "rss" | "flash"; sourceName: string; title: string; url: string; summary: string | null; publishedAt: number; imageUrl?: string | null }
export interface FeedEvent { id: string; title: string; category: string; summary: string | null; analysis: EventAnalysis | null; sources: FeedSource[]; heat: number | null; score: number; reason: string }
export interface HomeFeedResource { revision: number; events: FeedEvent[]; history?: { event: FeedEvent; viewedAt: number }[]; savedCollections?: { event: FeedEvent; savedAt: number }[]; legacySavedEventIds?: string[]; status: "idle" | "running" | "ready" | "failed"; failure: string | null; updatedAtMs: number | null; sourceWarnings: string[]; flash: { items: FeedSource[]; updatedAtMs: number | null; failure: string | null } }
export type FeedFeedbackKind = "read" | "save" | "unsave" | "more" | "less";
function invalid(): never { throw new Error("home_feed_contract_invalid"); }
function obj(v: unknown): Record<string, unknown> { if (!v || typeof v !== "object" || Array.isArray(v)) invalid(); return v as Record<string, unknown>; }
function text(v: unknown, max = 8000): string { if (typeof v !== "string" || !v.trim() || v.length > max) invalid(); return v; }
function list(v: unknown, max = Number.MAX_SAFE_INTEGER): unknown[] { if (!Array.isArray(v) || v.length > max) invalid(); return v; }
function number(v: unknown, max = Number.MAX_SAFE_INTEGER): number { if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) invalid(); return v; }
function nullableText(v: unknown): string | null { return v === null ? null : text(v); }
function nullableNumber(v: unknown): number | null { return v === null ? null : number(v); }
function source(v: unknown): FeedSource {
  const s = obj(v); const kind = s.kind;
  if (kind !== "wechat" && kind !== "rss" && kind !== "flash") invalid();
  const url = text(s.url); const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) invalid();
  return { id: text(s.id, 500), kind, sourceName: text(s.sourceName, 200), title: text(s.title, 300), url, imageUrl: s.imageUrl == null ? null : imageUrl(s.imageUrl), summary: nullableText(s.summary), publishedAt: number(s.publishedAt) };
}
function imageUrl(value: unknown): string {
  const url = text(value); const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) invalid();
  return url;
}
export function decodeHomeFeed(v: unknown): HomeFeedResource {
  const root = obj(v); const status = root.status;
  if (status !== "idle" && status !== "running" && status !== "ready" && status !== "failed") invalid();
  const assigned = new Set<string>(); const eventIds = new Set<string>();
  // Retained local stories grow beyond the shared active corpus. Storage and transport
  // bound snapshot bytes; validate every event without imposing an unrelated count cap.
  // The view still renders progressively, and evidence bounds remain per event.
  const events = list(root.events).map<FeedEvent>(v => {
    const e = obj(v); const sources = list(e.sources, 1000).map(source); if (!sources.length) invalid();
    const ids = sources.map(s => `${s.kind}:${s.id}`);
    for (const id of ids) { if (assigned.has(id)) invalid(); assigned.add(id); }
    const id = text(e.id, 512); if (eventIds.has(id)) invalid(); eventIds.add(id);
    const analyzedIds = e.analysis === null ? [] : list(obj(e.analysis).sourceIds, 24).map(value => text(value, 512));
    if (analyzedIds.some(id => !ids.includes(id))) invalid();
    const analysis = e.analysis === null ? null : decodeAnalysisBatch({ schemaVersion: 1, batchId: id, events: [e.analysis] }, id, analyzedIds).events[0];
    return { id, sources, analysis, title: text(e.title, 300), category: text(e.category, 60), summary: nullableText(e.summary), heat: e.heat === null ? null : number(e.heat, 100), score: number(e.score, 100), reason: text(e.reason, 500) };
  });
  const flash = obj(root.flash); const revision = number(root.revision); if (!Number.isSafeInteger(revision)) invalid();
  const history = list(root.history ?? [], 100).map(value => {
    const entry = obj(value);
    // Merged events may overlap historical evidence: validate each snapshot independently.
    const snapshot = decodeHomeFeed({ ...root, events: [entry.event], history: [], savedCollections: [] }).events[0];
    return { event: snapshot, viewedAt: number(entry.viewedAt) };
  });
  const savedCollections = list(root.savedCollections ?? [], 500).map(value => {
    const entry = obj(value);
    const snapshot = decodeHomeFeed({ ...root, events: [entry.event], history: [], savedCollections: [] }).events[0];
    return { event: snapshot, savedAt: number(entry.savedAt) };
  });
  return { revision, events, history, savedCollections, legacySavedEventIds: list(root.legacySavedEventIds ?? [], 500).map(id => text(id, 512)), status, failure: nullableText(root.failure), updatedAtMs: nullableNumber(root.updatedAtMs), sourceWarnings: list(root.sourceWarnings, 8).map(v => text(v, 100)), flash: { items: list(flash.items, 300).map(source), updatedAtMs: nullableNumber(flash.updatedAtMs), failure: nullableText(flash.failure) } };
}

export interface FeedSearchResource { events: FeedEvent[]; semantic: boolean }
export function decodeFeedSearch(value: unknown): FeedSearchResource {
  const root = obj(value);
  if (typeof root.semantic !== "boolean") invalid();
  const feed = decodeHomeFeed({revision: 0, events: root.events, status: "ready", failure: null, updatedAtMs: null, sourceWarnings: [], flash: {items: [], updatedAtMs: null, failure: null}});
  return {events: feed.events, semantic: root.semantic};
}

export interface FeedPreferences {
  revision: number;
  interests: { id: string; name: string; description: string; color: string; weight: number }[];
  mutes: { id: string; text: string; semantic: boolean }[];
}
export interface FeedArchiveResource { events: FeedEvent[]; nextCursor: string | null }
export function decodeFeedArchive(value: unknown): FeedArchiveResource {
  const root = obj(value);
  const events = list(root.events, 24).map(event => decodeFeedSearch({events:[event],semantic:false}).events[0]);
  const nextCursor = root.nextCursor === null ? null : text(root.nextCursor, 100);
  if (nextCursor !== null && !/^[1-9]\d*$/.test(nextCursor)) invalid();
  return {events, nextCursor};
}
export function decodeFeedPreferences(value: unknown): FeedPreferences {
  const root = obj(value); const ids = new Set<string>();
  const id = (v:unknown) => { const key=text(v,80);if(ids.has(key))invalid();ids.add(key);return key; };
  return {
    revision: number(root.revision),
    interests: list(root.interests,20).map(value => {
      const i=obj(value);const color=text(i.color,7);if(!/^#[0-9a-f]{6}$/i.test(color))invalid();
      return {id:id(i.id),name:text(i.name,30),description:text(i.description,200),color,weight:number(i.weight,2)};
    }),
    mutes: list(root.mutes,50).map(value => { const m=obj(value);if(typeof m.semantic!=="boolean")invalid();return {id:id(m.id),text:text(m.text,200),semantic:m.semantic}; }),
  };
}

export interface FeedReadingResource {status:"ready"|"pending"|"failed"|"unavailable"; basis:"article"|"excerpt"; truncated:boolean; result:{bullets:string[];bottomLine:string;readMinutes:number}|null}
export function decodeFeedReading(value: unknown): FeedReadingResource {
  const v=obj(value); if(v.status!=="ready"&&v.status!=="pending"&&v.status!=="failed"&&v.status!=="unavailable")invalid();
  if(v.basis!=="article"&&v.basis!=="excerpt"||typeof v.truncated!=="boolean")invalid();
  const r=v.result===null?null:obj(v.result); if((v.status==="ready")!==(r!==null))invalid();
  return {status:v.status,basis:v.basis,truncated:v.truncated,result:r?{bullets:list(r.bullets,6).map(x=>text(x,600)),bottomLine:text(r.bottomLine,800),readMinutes:number(r.readMinutes,120)}:null};
}

export type FeedSyncAction = "status"|"enable"|"disable"|"upload"|"download";
export interface FeedSyncResource {enabled:boolean;remoteRevision:number|null;savedCount:number|null;historyCount:number|null}
export function decodeFeedSync(value:unknown):FeedSyncResource {const v=obj(value);if(typeof v.enabled!=="boolean")invalid();return {enabled:v.enabled,remoteRevision:nullableNumber(v.remoteRevision),savedCount:nullableNumber(v.savedCount),historyCount:nullableNumber(v.historyCount)};}
