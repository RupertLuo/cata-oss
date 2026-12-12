import { useCallback, useEffect, useRef, useState } from "react";
import type { HomeChannelActions } from "../../state/selected-channel/home/binding";
import type { FeedFeedbackKind, HomeFeedResource } from "../../local-backend/selected-channel/home/feed";

type Snapshot = { owner: string; displayed: HomeFeedResource; pending: HomeFeedResource | null };
const readable = (feed: HomeFeedResource) => feed.events.filter(event => event.analysis !== null || event.sources.length > 1 || Boolean(event.summary?.trim()));
const signature = (feed: HomeFeedResource) => JSON.stringify(readable(feed).map(event => ({
  ...event, sources: event.sources.map(({ imageUrl: _image, ...source }) => source),
})));

// A cluster may change identity while its source remains the same. Only merge media
// for the exact source identity and article URL, never new facts or source membership.
function mergePhotos(displayed: HomeFeedResource, incoming: HomeFeedResource) {
  const key = (source: HomeFeedResource["events"][number]["sources"][number]) => JSON.stringify([source.kind, source.id, source.url]);
  const photos = new Map(incoming.events.flatMap(event => event.sources)
    .filter(source => source.imageUrl).map(source => [key(source), source.imageUrl]));
  return displayed.events.map(event => {
    let changed = false;
    const sources = event.sources.map(source => {
      const imageUrl = photos.get(key(source));
      if (!imageUrl || imageUrl === source.imageUrl) return source;
      changed = true;
      return { ...source, imageUrl };
    });
    return changed ? { ...event, sources } : event;
  });
}

// Cruxwire's pendingDigest/applyPendingDigest: background work must not move cards being read.
export function useHomeFeed(actions: HomeChannelActions, authorityKey: string, active: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<{ owner: string; value: unknown } | null>(null);
  const generation = useRef(0);
  const sequence = useRef(0);
  const mutations = useRef(0);
  const mutationQueue = useRef<Promise<unknown>>(Promise.resolve());
  const running = useRef(false);
  const mediaUntil = useRef(0);
  const mediaRequest = useRef(0);
  const pollSoon = useRef<(() => void) | null>(null);
  const prioritizeMedia = useCallback(async (eventIds: string[]) => {
    if (!actions.prioritizeFeedMedia) return;
    const owner = generation.current;
    const request = ++mediaRequest.current;
    try {
      await actions.prioritizeFeedMedia(eventIds);
      if (owner !== generation.current || request !== mediaRequest.current) return;
      mediaUntil.current = eventIds.length ? Date.now() + 60000 : 0;
      pollSoon.current?.();
    } catch {
      // Media is optional. Normal feed polling and the bounded backend worker remain available.
    }
  }, [actions]);
  useEffect(() => { generation.current += 1; return () => { generation.current += 1; }; }, [authorityKey, actions]);
  const execute = useCallback(async (operation: () => Promise<HomeFeedResource>, apply = false) => {
    const owner = generation.current; const request = ++sequence.current;
    try {
      const value = await operation();
      if (owner !== generation.current || request !== sequence.current) return;
      running.current = value.status === "running";
      setSnapshot(previous => {
        if (!previous || previous.owner !== authorityKey || apply || readable(previous.displayed).length === 0) {
          return { owner: authorityKey, displayed: value, pending: null };
        }
        const changed = signature(value) !== signature(previous.displayed);
        return {
          owner: authorityKey,
          // Flash and progress remain live; event content, layout and ordering stay fixed.
          displayed: { ...value, events: mergePhotos(previous.displayed, value) },
          pending: changed ? value : null,
        };
      });
      setError(null);
      return true;
    } catch (value) {
      if (owner === generation.current && request === sequence.current) setError({ owner: authorityKey, value });
      return false;
    }
  }, [authorityKey]);
  // A read arriving during a save must not discard that save's acknowledgement.
  const mutate = useCallback((operation: () => Promise<HomeFeedResource>, apply = false) => {
    const owner = generation.current;
    mutations.current += 1;
    sequence.current += 1;
    const next = mutationQueue.current.then(async () => {
      if (owner !== generation.current) return false;
      return execute(operation, apply);
    }).finally(() => { mutations.current -= 1; });
    mutationQueue.current = next.catch(() => undefined);
    return next;
  }, [execute]);
  useEffect(() => {
    if (!active || !actions.readFeed) return;
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    let entering = true;
    const poll = async () => {
      clearTimeout(timer);
      if (abort.signal.aborted || document.hidden || polling) return;
      polling = true;
      try {
        if (!mutations.current) {
          const applied = await execute(() => actions.readFeed!(abort.signal), entering);
          if (applied) entering = false;
        }
      } finally {
        polling = false;
        if (!abort.signal.aborted && !document.hidden) timer = setTimeout(() => void poll(), running.current || Date.now() < mediaUntil.current ? 5000 : 30000);
      }
    };
    pollSoon.current = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void poll(), 1000);
    };
    const visibility = () => { clearTimeout(timer); if (!document.hidden) void poll(); };
    document.addEventListener("visibilitychange", visibility);
    void poll();
    return () => { pollSoon.current = null; mediaUntil.current = 0; abort.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", visibility);
      // mutate() already superseded any in-flight poll; leaving home must not drop a save acknowledgement.
      if (!mutations.current) sequence.current += 1; };
  }, [active, actions, execute]);
  const refresh = useCallback(async () => {
    if (actions.refreshFeed) await mutate(() => actions.refreshFeed!(), true);
  }, [actions, mutate]);
  const applyUpdates = useCallback(() => {
    setSnapshot(previous => previous?.owner === authorityKey && previous.pending
      ? { owner: authorityKey, displayed: previous.pending, pending: null } : previous);
  }, [authorityKey]);
  const feedback = useCallback(async (eventId: string, kind: FeedFeedbackKind) => {
    return actions.feedbackFeed ? mutate(() => actions.feedbackFeed!(eventId, kind)) : false;
  }, [actions, mutate]);
  const owned = snapshot?.owner === authorityKey ? snapshot : null;
  const displayedIds = new Set(owned ? readable(owned.displayed).map(event => event.id) : []);
  const newCount = owned?.pending ? readable(owned.pending).filter(event => !displayedIds.has(event.id)).length : 0;
  return {
    feed: owned?.displayed ?? null, latestFeed: owned?.pending ?? owned?.displayed ?? null, error: error?.owner === authorityKey ? error.value : null,
    hasUpdates: Boolean(owned?.pending), newCount, applyUpdates, refresh, feedback, prioritizeMedia,
  };
}
