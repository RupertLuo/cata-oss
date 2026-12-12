// Boundary: owns file-tree expansion, filtering, page requests, and invalidation projection.
// File mutations and keyboard focus stay in FileExplorer.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FileInvalidationResource,
  FilePageResource,
  FileRootDescriptor,
  FileRootTarget,
} from "../../local-backend/contracts";
import { recordFailure } from "../../platform/error-diagnostics";
import { buildFilterMatches, buildVisibleNodes, wasRemovedFromPages } from "./file-tree-model";

export interface FileTreeViewState {
  expanded?: Set<string>;
  filter?: string;
  filterCollapsed?: Set<string>;
  selectedNode?: string | null;
  activeNode?: string;
  scrollTop?: number;
  loadedCounts?: Record<string, number>;
}

export interface FileTreeOptions {
  viewState?: FileTreeViewState;
  refreshVersion?: number;
  onRefreshDirectory?: (
    target: FileRootTarget, directory: string, loadedCount: number,
    pageSize: number, signal?: AbortSignal,
  ) => Promise<unknown>;
  active: boolean;
  invalidation?: FileInvalidationResource;
  onLoadPage: (
    target: FileRootTarget,
    directory: string,
    offset: number,
    limit: number,
  ) => Promise<unknown> | unknown;
  pageSize: number;
  pages: Record<string, FilePageResource>;
  root: FileRootDescriptor;
}

export function useFileTree({
  active,
  viewState,
  refreshVersion,
  onRefreshDirectory,
  invalidation,
  onLoadPage,
  pageSize,
  pages,
  root,
}: FileTreeOptions) {
  const [expanded, setExpanded] = useState<Set<string>>(() => viewState?.expanded ?? new Set([""]));
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, true>>({});
  const [stale, setStale] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState(viewState?.filter ?? "");
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(
    () => viewState?.filterCollapsed ?? new Set(),
  );
  useEffect(() => {
    if (!viewState) return;
    viewState.loadedCounts ??= {};
    for (const [directory, page] of Object.entries(pages)) viewState.loadedCounts[directory] = page.entries.length;
  }, [pages, viewState]);
  const latest = useRef({ active, pages, onRefreshDirectory });
  latest.current = { active, pages, onRefreshDirectory };
  const renamedRanges = useRef(new Map<string, number>());
  const controllers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    if (viewState) Object.assign(viewState, { expanded, filter, filterCollapsed });
  }, [expanded, filter, filterCollapsed, viewState]);
  useEffect(() => {
    if (!active) for (const controller of controllers.current.values()) controller.abort();
  }, [active]);
  const requested = useRef(new Set<string>());
  const inFlight = useRef(new Set<string>());
  const pendingRefresh = useRef(new Set<string>());
  const rootGeneration = useRef(0);
  const handledInvalidation = useRef<number | null>(null);
  const staleRevisions = useRef(new Map<string, string | undefined>());
  const visibleDirectoriesBeforeReset = useRef<string[]>([""]);

  useEffect(() => {
    rootGeneration.current += 1;
    setExpanded(viewState?.expanded ?? new Set([""]));
    setLoading(new Set());
    setErrors({});
    setStale(new Set());
    setFilter(viewState?.filter ?? "");
    setFilterCollapsed(viewState?.filterCollapsed ?? new Set());
    renamedRanges.current.clear();
    requested.current.clear();
    inFlight.current.clear();
    pendingRefresh.current.clear();
    handledInvalidation.current = null;
    staleRevisions.current.clear();
    visibleDirectoriesBeforeReset.current = [""];
    return () => {
      rootGeneration.current += 1;
      for (const controller of controllers.current.values()) controller.abort();
      controllers.current.clear();
    };
  }, [root.key]);

  const clearStale = useCallback((directory: string) => {
    staleRevisions.current.delete(directory);
    setStale((current) => {
      if (!current.has(directory)) return current;
      const next = new Set(current);
      next.delete(directory);
      return next;
    });
  }, []);

  const load = useCallback(
    (directory: string, offset = 0, force = false): void => {
      if (!latest.current.active) return;
      const requestKey = `${root.key}\0${directory}`;
      if (inFlight.current.has(requestKey)) {
        if (force) pendingRefresh.current.add(requestKey);
        return;
      }

      const pageRequestKey = `${requestKey}\0${offset}`;
      if (!force && requested.current.has(pageRequestKey)) return;
      if (force) for (const key of requested.current) {
        if (key.startsWith(`${requestKey}\0`)) requested.current.delete(key);
      }
      requested.current.add(pageRequestKey);
      inFlight.current.add(requestKey);
      const generation = rootGeneration.current;
      setLoading((current) => new Set(current).add(directory));
      setErrors((current) => {
        if (!current[directory]) return current;
        const next = { ...current };
        delete next[directory];
        return next;
      });
      const controller = new AbortController();
      controllers.current.set(requestKey, controller);
      const refresh = latest.current.onRefreshDirectory;
      const read = offset === 0 && refresh
        ? () => refresh(root.target, directory,
          Math.max(pageSize, latest.current.pages[directory]?.entries.length ?? 0, renamedRanges.current.get(directory) ?? 0, viewState?.loadedCounts?.[directory] ?? 0), pageSize, controller.signal)
        : () => onLoadPage(root.target, directory, offset, pageSize);
      (async () => read())().then(
        () => {
          if (generation !== rootGeneration.current) return;
          renamedRanges.current.delete(directory);
          inFlight.current.delete(requestKey);
          controllers.current.delete(requestKey);
          // A newer invalidation must be read after this snapshot finishes. Multiple
          // invalidations while it was pending need just one follow-up request.
          if (pendingRefresh.current.delete(requestKey) && latest.current.active) {
            load(directory, 0, true);
            return;
          }
          setLoading((current) => without(current, directory));
          // A finished refresh is no longer pending, even when the reload found no new revision
          // (a full rescan triggered by filtered-out changes leaves the directory identical).
          clearStale(directory);
        },
        (error) => {
          if (generation !== rootGeneration.current) return;
          inFlight.current.delete(requestKey);
          controllers.current.delete(requestKey);
          requested.current.delete(pageRequestKey);
          // Keep cached rows and wait for the next browsing or lifecycle event.
          const pending = pendingRefresh.current.delete(requestKey);
          if (controller.signal.aborted) {
            setLoading((current) => without(current, directory));
            if (pending && latest.current.active) load(directory, 0, true);
            return;
          }
          recordFailure("file-explorer.page.load", error);
          setLoading((current) => without(current, directory));
          setErrors((current) => ({ ...current, [directory]: true }));
          // A failed refresh is reported as an error, not as a refresh that never ends.
          clearStale(directory);
        },
      );
    },
    [clearStale, onLoadPage, pageSize, root.key, root.target, viewState],
  );

  useEffect(() => {
    if (!active || refreshVersion !== undefined) return;
    const initialSnapshot =
      invalidation &&
      !invalidation.fullRescan &&
      invalidation.changedPaths.length === 0;
    const handledSnapshot =
      invalidation && handledInvalidation.current === invalidation.revision;
    if (
      !pages[""] &&
      !errors[""] &&
      (!invalidation || initialSnapshot || handledSnapshot)
    ) {
      load("");
    }
  }, [active, errors, invalidation, load, pages, refreshVersion]);

  const filterQuery = filter.trim().toLocaleLowerCase("zh-CN");
  const filterMatches = useMemo(
    () => buildFilterMatches(pages, filterQuery),
    [filterQuery, pages],
  );
  const visibleNodes = useMemo(
    () =>
      buildVisibleNodes(
        root.key,
        pages,
        expanded,
        filterMatches,
        filterCollapsed,
      ),
    [expanded, filterCollapsed, filterMatches, pages, root.key],
  );
  const isDirectoryExpanded = useCallback(
    (directory: string) =>
      filterMatches &&
      (directory === "" || filterMatches.ancestorDirectories.has(directory))
        ? !filterCollapsed.has(directory)
        : expanded.has(directory),
    [expanded, filterCollapsed, filterMatches],
  );
  const visibleDirectories = useMemo(
    () => [
      "",
      ...visibleNodes.flatMap((node) =>
        node.entry?.kind === "directory" &&
        isDirectoryExpanded(node.entry.relativePath)
          ? [node.entry.relativePath]
          : [],
      ),
    ],
    [isDirectoryExpanded, visibleNodes],
  );

  useEffect(() => {
    if (!active) return;
    for (const directory of visibleDirectories) {
      if (directory && !pages[directory] && !errors[directory]) load(directory);
    }
  }, [active, errors, load, pages, visibleDirectories]);

  useEffect(() => {
    if (!active || !invalidation || invalidation.rootKey !== root.key) return;
    if (handledInvalidation.current === invalidation.revision) return;
    handledInvalidation.current = invalidation.revision;
    const directoriesToRefresh = pages[""]
      ? visibleDirectories
      : visibleDirectoriesBeforeReset.current;
    const cachedDirectories = Object.keys(pages);
    const staleDirectories = [
      ...new Set([...cachedDirectories, ...directoriesToRefresh]),
    ].filter(
      (directory) =>
        invalidation.fullRescan ||
        invalidation.changedPaths.some((path) =>
          affectsDirectory(directory, path),
        ),
    );
    const affected = directoriesToRefresh.filter(
      (directory) =>
        staleDirectories.includes(directory) &&
        (invalidation.fullRescan ||
          invalidation.changedPaths.some((path) =>
            affectsDirectory(directory, path),
          )),
    );
    for (const directory of staleDirectories) {
      staleRevisions.current.set(directory, pages[directory]?.revision);
    }
    setStale(new Set(staleDirectories));
    for (const directory of affected) {
      const requestKey = `${root.key}\0${directory}`;
      if (inFlight.current.has(requestKey)) pendingRefresh.current.add(requestKey);
      else load(directory, 0, true);
    }
  }, [active, invalidation, load, pages, root.key, visibleDirectories]);

  const visibleRef = useRef(visibleDirectories);
  visibleRef.current = visibleDirectories;
  useEffect(() => {
    if (!active || refreshVersion === undefined) return;
    const timer = window.setTimeout(() => {
      for (const directory of visibleRef.current) load(directory, 0, true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [active, refreshVersion, root.key, load]);

  useEffect(() => {
    if (pages[""]) visibleDirectoriesBeforeReset.current = visibleDirectories;
  }, [pages, visibleDirectories]);

  useEffect(() => {
    setStale((current) => {
      const next = new Set(current);
      for (const directory of current) {
        if (!staleRevisions.current.has(directory)) continue;
        const before = staleRevisions.current.get(directory);
        const after = pages[directory]?.revision;
        if (after !== undefined && after !== before) {
          next.delete(directory);
          staleRevisions.current.delete(directory);
        }
      }
      return next.size === current.size ? current : next;
    });
  }, [pages]);

  const toggle = useCallback(
    (directory: string) => {
      if (
        filterMatches &&
        (directory === "" || filterMatches.ancestorDirectories.has(directory))
      ) {
        if (filterCollapsed.has(directory)) load(directory, 0, true);
        setFilterCollapsed((current) => {
          const next = new Set(current);
          if (next.has(directory)) next.delete(directory);
          else next.add(directory);
          return next;
        });
        return;
      }
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(directory)) next.delete(directory);
        else next.add(directory);
        return next;
      });
      if (!expanded.has(directory)) load(directory, 0, true);
    },
    [expanded, filterCollapsed, filterMatches, load],
  );

  // A renamed directory keeps its expansion, but the new paths hold no cached
  // page yet and the invalidation for this revision was projected against the
  // old names, so reload each moved branch here.
  const retargetDirectory = useCallback(
    (from: string, to: string) => {
      // Collapsed branches also retain their loaded range when their paths move.
      // Persist it in viewState so closing the tree before reopening a branch
      // does not discard the range along with this hook's refs.
      const directories = new Set([
        ...Object.keys(latest.current.pages),
        ...Object.keys(viewState?.loadedCounts ?? {}),
        ...renamedRanges.current.keys(),
      ]);
      for (const directory of directories) {
        if (directory !== from && !directory.startsWith(`${from}/`)) continue;
        const destination = `${to}${directory.slice(from.length)}`;
        const loadedCount = Math.max(
          latest.current.pages[directory]?.entries.length ?? 0,
          viewState?.loadedCounts?.[directory] ?? 0,
          renamedRanges.current.get(directory) ?? 0,
        );
        renamedRanges.current.delete(directory);
        renamedRanges.current.set(destination, loadedCount);
        if (viewState) {
          viewState.loadedCounts ??= {};
          delete viewState.loadedCounts[directory];
          viewState.loadedCounts[destination] = loadedCount;
        }
      }
      const moved = [...expanded]
        .filter(
          (directory) =>
            directory === from || directory.startsWith(`${from}/`),
        )
        .map((directory) => `${to}${directory.slice(from.length)}`);
      if (moved.length === 0) return;
      setExpanded((current) => {
        const next = new Set(current);
        for (const directory of current) {
          if (directory !== from && !directory.startsWith(`${from}/`)) continue;
          next.delete(directory);
          next.add(`${to}${directory.slice(from.length)}`);
        }
        return next;
      });
      for (const directory of moved) {
        load(directory, 0, true);
      }
    },
    [expanded, load, viewState],
  );

  const forgetDirectory = useCallback((directory: string) => {
    const belongs = (path: string) => path === directory || path.startsWith(`${directory}/`);
    setExpanded((current) => new Set([...current].filter((path) => !belongs(path))));
    setFilterCollapsed((current) => new Set([...current].filter((path) => !belongs(path))));
    if (viewState?.loadedCounts) for (const path of Object.keys(viewState.loadedCounts)) {
      if (belongs(path)) delete viewState.loadedCounts[path];
    }
    for (const path of renamedRanges.current.keys()) if (belongs(path)) renamedRanges.current.delete(path);
    for (const [key, controller] of controllers.current) {
      if (!belongs(key.slice(root.key.length + 1))) continue;
      pendingRefresh.current.delete(key);
      controller.abort();
    }
  }, [root.key, viewState]);

  const previousPages = useRef<Record<string, FilePageResource>>({});
  useEffect(() => {
    for (const directory of expanded) {
      if (wasRemovedFromPages(directory, previousPages.current, pages)) forgetDirectory(directory);
    }
    previousPages.current = pages;
  }, [expanded, forgetDirectory, pages]);

  const changeFilter = useCallback((value: string) => {
    setFilter(value);
    setFilterCollapsed(new Set());
  }, []);

  return {
    errors,
    filter,
    filterMatches,
    isDirectoryExpanded,
    load,
    loading,
    changeFilter,
    retargetDirectory,
    forgetDirectory,
    stale,
    toggle,
    visibleNodes,
    visibleDirectories,
  };
}

function affectsDirectory(directory: string, changedPath: string): boolean {
  return (
    directory === "" ||
    changedPath === directory ||
    changedPath.startsWith(`${directory}/`) ||
    directory.startsWith(`${changedPath}/`)
  );
}

function without(values: Set<string>, value: string): Set<string> {
  const next = new Set(values);
  next.delete(value);
  return next;
}
