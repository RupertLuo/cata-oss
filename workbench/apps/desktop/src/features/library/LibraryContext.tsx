import { libraryFailure } from "./failure";
// Boundary: library presentation and source menus; all durable writes use the backend binding.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { HomeFeedResource } from "../../local-backend/selected-channel/home/feed";
import { collectionContext, collectionReferenceId } from "./collection-context";
import type { DraftInsert } from "../../local-backend/transfer-station";
import type { TransferSourceRef } from "../../local-backend/transfer-station";
import type { TransferStationBinding } from "../transfer-station";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { LibraryDeleteDialog } from "./LibraryDeleteDialog";
import type { AppFailure } from "../../local-backend/app-failure";
import "./library.css";

export function sourceKey(source: TransferSourceRef): string {
  switch (source.kind) {
    case "wechat":
    case "rss":
      return `${source.kind}:${source.articleId}`;
    case "file":
      return `file:${source.absolutePath}`;
    case "brokerReport":
      return `brokerReport:${source.reportId}`;
    case "followedCompany":
      return `followedCompany:${source.unifiedSocialCreditCode}`;
  }
}
export { useLibrary } from "./library-context-value";
import { LibraryContext, useLibrary } from "./library-context-value";

export function LibraryProvider({
  binding,
  readFeed,
  feedbackFeed,
  onOpenLibrary,
  renderFilePreview,
  children,
}: {
  binding: TransferStationBinding;
  readFeed?: (signal?: AbortSignal) => Promise<HomeFeedResource>;
  feedbackFeed?: (eventId: string, kind: "unsave") => Promise<HomeFeedResource>;
  renderFilePreview(path: string, title: string): ReactNode;
  onOpenLibrary(): void;
  children: ReactNode;
}) {
  const [collections, setCollections] = useState<NonNullable<HomeFeedResource["savedCollections"]>>([]);
  // The home page already polls the full feed; reuse its saved snapshot instead of reading again.
  // Full reads take seconds and can finish out of order, so an older revision must not restore a removed collection.
  const collectionsRevision = useRef(-1);
  // Any snapshot answers "which collections are saved" for good, so the read below stays a one-off
  // per account: views come and go, but they must not restart the most expensive read in the app.
  const collectionsKnown = useRef(false);
  const collectionsReading = useRef(false);
  const [collectionsStatus, setCollectionsStatus] = useState<"pending" | "ready" | "error">("pending");
  const receiveFeed = useCallback((feed: HomeFeedResource) => {
    if (feed.revision < collectionsRevision.current) return;
    collectionsRevision.current = feed.revision;
    collectionsKnown.current = true;
    setCollections(feed.savedCollections ?? []);
    setCollectionsStatus("ready");
  }, []);
  // Owned here rather than in the views: an unmounting view must not cancel the read, or switching
  // tabs while it runs leaves the saved collections permanently unknown.
  const ensureCollections = useCallback(() => {
    if (!readFeed || collectionsKnown.current || collectionsReading.current) return;
    collectionsReading.current = true;
    setCollectionsStatus("pending");
    readFeed()
      .then(receiveFeed)
      .catch(() => {
        // A home snapshot may have answered the read while this request was pending.
        if (!collectionsKnown.current) setCollectionsStatus("error");
      })
      .finally(() => { collectionsReading.current = false; });
  }, [readFeed, receiveFeed]);
  const resolveCollection = async (id: string): Promise<DraftInsert> => {
    if (!readFeed) throw new Error("collection_unavailable");
    // Use the account-scoped saved snapshot the sidebar shows; never substitute a newly ranked event.
    // A full feed read costs seconds on large accounts; home feed reads keep this snapshot current.
    const collection = collections.find(entry => collectionReferenceId(entry.event.id) === id);
    if (!collection) throw new Error("收藏集合已被移除，请刷新资料库。");
    return { kind: "quote", title: collection.event.title, text: collectionContext(collection) };
  };
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    source: TransferSourceRef;
    onOpen?: () => void;
  } | null>(null);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingUnfavorite, setPendingUnfavorite] = useState<string | null>(
    null,
  );
  const lastSave = useRef<{
    source: TransferSourceRef;
    favorite: boolean;
    title?: string;
  } | null>(null);
  useEffect(() => {
    if (!notice || busy) return;
    const timer = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timer);
  }, [notice, busy]);
  const [selectedIds, updateSelectedIds] = useState<string[]>([]);
  const composer = useRef<((id: string) => void) | null>(null);
  const registerComposer = useCallback(
    (toggle: ((id: string) => void) | null) => {
      composer.current = toggle;
    },
    [],
  );
  const setSelectedIds = useCallback(
    (ids: string[]) =>
      updateSelectedIds((old) =>
        old.join("\0") === ids.join("\0") ? old : ids,
      ),
    [],
  );
  const [pendingIds, updatePendingIds] = useState<string[]>([]);
  const setPendingIds = useCallback(
    (ids: string[]) =>
      updatePendingIds((old) =>
        old.join("\0") === ids.join("\0") ? old : ids,
      ),
    [],
  );
  const openSourceMenu = useCallback(
    (event: MouseEvent, source: TransferSourceRef, onOpen?: () => void) => {
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY, source, onOpen });
    },
    [],
  );
  const item = menu
    ? binding.state.items.find(
        (item) => item.sourceKey === sourceKey(menu.source),
      )
    : undefined;
  const saveSource = async (
    source: TransferSourceRef,
    favorite: boolean,
    title?: string,
  ) => {
    if (busy) return false;
    lastSave.current = { source, favorite, title };
    const current = binding.state.items.find(
      (entry) => entry.sourceKey === sourceKey(source),
    );
    if (
      favorite &&
      current?.favoritedAt != null &&
      current.inReadlist === false
    ) {
      setPendingUnfavorite(current.id);
      setMenu(null);
      return false;
    }
    setBusy(true);
    setFailure(null);
    setNotice("正在保存到资料库…");
    try {
      if (favorite && current?.favoritedAt != null) {
        if (!binding.actions.changeLibrary)
          throw new Error("library_unavailable");
        await binding.actions.changeLibrary([current.id], "unfavorite");
        setNotice("已取消收藏");
      } else {
        if (!binding.actions.saveLibrary)
          throw new Error("library_unavailable");
        await binding.actions.saveLibrary(source, favorite, title);
        setNotice(favorite ? "已收藏" : "已加入 Readlist");
      }
      setMenu(null);
      return true;
    } catch (error) {
      setNotice("");
      setFailure(libraryFailure(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = (favorite: boolean) => {
    if (menu) void saveSource(menu.source, favorite);
  };
  const confirmUnfavorite = async () => {
    if (!pendingUnfavorite || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      if (!binding.actions.changeLibrary)
        throw new Error("library_unavailable");
      await binding.actions.changeLibrary(
        [pendingUnfavorite],
        "unfavorite",
        true,
      );
      setPendingUnfavorite(null);
      setNotice("已从资料库移除");
    } catch (error) {
      setFailure(libraryFailure(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <LibraryContext.Provider
      value={{
        binding,
        collections,
        collectionsStatus: readFeed ? collectionsStatus : "ready",
        ensureCollections,
        receiveFeed,
        resolveCollection,
        removeCollection: async id => {
          if (!feedbackFeed) throw new Error("collection_unavailable");
          receiveFeed(await feedbackFeed(id, "unsave"));
        },
        renderFilePreview,
        openSourceMenu,
        saveSource,
        selectedIds,
        setSelectedIds,
        pendingIds,
        setPendingIds,
        registerComposer,
        toggleReference: (id) => composer.current?.(id),
      }}
    >
      {children}
      <CatalystMenu.Root
        open={menu !== null}
        onOpenChange={(open) => {
          if (!open) setMenu(null);
        }}
      >
        <CatalystMenu.Portal>
          <CatalystMenu.Positioner
            anchor={{
              getBoundingClientRect: () =>
                DOMRect.fromRect({
                  x: menu?.x ?? 0,
                  y: menu?.y ?? 0,
                  width: 0,
                  height: 0,
                }),
            }}
            side="bottom"
            align="start"
          >
            <CatalystMenu.Popup aria-label="保存到资料库" className="catalyst-action-menu">
              {menu?.onOpen ? (
                <CatalystMenu.Item
                  onClick={() => {
                    menu.onOpen?.();
                    setMenu(null);
                  }}
                >
                  打开
                </CatalystMenu.Item>
              ) : null}
              <CatalystMenu.Group>
                <CatalystMenu.GroupLabel className="catalyst-menu-group-label">保存到资料库</CatalystMenu.GroupLabel>
                <CatalystMenu.Item
                  disabled={busy || Boolean(item && item.inReadlist !== false)}
                  onClick={() => void save(false)}
                >
                  {item && item.inReadlist !== false
                    ? "已加入 Readlist"
                    : "加入 Readlist"}
                </CatalystMenu.Item>
                <CatalystMenu.Item
                  disabled={busy}
                  onClick={() => void save(true)}
                >
                  {item?.favoritedAt != null ? "取消收藏" : "收藏"}
                </CatalystMenu.Item>
              </CatalystMenu.Group>
            </CatalystMenu.Popup>
          </CatalystMenu.Positioner>
        </CatalystMenu.Portal>
      </CatalystMenu.Root>
      <LibraryDeleteDialog
        open={pendingUnfavorite !== null}
        busy={busy}
        deleteCount={1}
        keepCount={0}
        failure={failure}
        onCancel={() => setPendingUnfavorite(null)}
        onConfirm={() => void confirmUnfavorite()}
      />
      {notice || failure ? (
        <div className="library-toast" role="status">
          {notice}
          {failure ? (
            <ErrorNotice compact context="保存资料失败" failure={failure} />
          ) : null}
          {failure && lastSave.current ? (
            <button
              disabled={busy}
              onClick={() => {
                if (lastSave.current)
                  void saveSource(
                    lastSave.current.source,
                    lastSave.current.favorite,
                    lastSave.current.title,
                  );
              }}
            >
              重试
            </button>
          ) : null}
          <button onClick={onOpenLibrary}>查看资料库</button>
          <button
            aria-label="关闭资料库反馈"
            onClick={() => {
              setNotice("");
              setFailure(null);
            }}
          >
            ×
          </button>
        </div>
      ) : null}
    </LibraryContext.Provider>
  );
}

export function LibrarySaveMenuItems({
  source,
  title,
}: {
  source: TransferSourceRef;
  /** What the saved item is called. Callers whose file names repeat across items supply it. */
  title?: string;
}) {
  const library = useLibrary();
  if (!library) return null;
  const item = library.binding.state.items.find(
    (item) => item.sourceKey === sourceKey(source),
  );
  return (
    <CatalystMenu.Group>
      <CatalystMenu.GroupLabel className="catalyst-menu-group-label">保存到资料库</CatalystMenu.GroupLabel>
      <CatalystMenu.Item
        disabled={Boolean(item && item.inReadlist !== false)}
        onClick={() => void library.saveSource(source, false, title)}
      >
        {item && item.inReadlist !== false
          ? "已加入 Readlist"
          : "加入 Readlist"}
      </CatalystMenu.Item>
      <CatalystMenu.Item onClick={() => void library.saveSource(source, true, title)}>
        {item?.favoritedAt != null ? "取消收藏" : "收藏"}
      </CatalystMenu.Item>
    </CatalystMenu.Group>
  );
}
