// Boundary: derives visible rows and filter ancestors from projected file pages.

import type {
  FileEntryResource,
  FilePageResource,
} from "../../local-backend/contracts";

export const ROOT_NODE = "\0workspace-root";

type VisibleNode = {
  entry?: FileEntryResource;
  id: string;
  level: number;
  parentId?: string;
};

export function buildVisibleNodes(
  rootKey: string,
  pages: Record<string, FilePageResource>,
  expanded: Set<string>,
  filterMatches: FilterMatches | null,
  filterCollapsed: Set<string>,
): VisibleNode[] {
  const nodes: VisibleNode[] = [{ id: ROOT_NODE, level: 1 }];
  const append = (directory: string, parentId: string, level: number) => {
    const filterExpanded =
      filterMatches &&
      (directory === "" || filterMatches.ancestorDirectories.has(directory));
    if (
      filterExpanded ? filterCollapsed.has(directory) : !expanded.has(directory)
    )
      return;
    for (const entry of uniqueEntries(pages[directory]?.entries ?? [])) {
      if (entry.rootKey !== rootKey) continue;
      if (filterMatches && !filterMatches.paths.has(entry.relativePath))
        continue;
      nodes.push({ id: entry.relativePath, entry, level, parentId });
      if (entry.kind === "directory")
        append(entry.relativePath, entry.relativePath, level + 1);
    }
  };
  append("", ROOT_NODE, 2);
  return nodes;
}

type FilterMatches = {
  ancestorDirectories: Set<string>;
  paths: Set<string>;
};

export function buildFilterMatches(
  pages: Record<string, FilePageResource>,
  query: string,
): FilterMatches | null {
  if (!query) return null;
  const paths = new Set<string>();
  const ancestorDirectories = new Set<string>();
  for (const page of Object.values(pages)) {
    for (const entry of page.entries) {
      if (!entry.name.toLocaleLowerCase("zh-CN").includes(query)) continue;
      paths.add(entry.relativePath);
      let ancestor = entry.relativePath;
      while (ancestor.includes("/")) {
        ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"));
        paths.add(ancestor);
        ancestorDirectories.add(ancestor);
      }
    }
  }
  return { ancestorDirectories, paths };
}

export function uniqueEntries(
  entries: FileEntryResource[],
): FileEntryResource[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.relativePath)) return false;
    seen.add(entry.relativePath);
    return true;
  });
}

// A complete refreshed parent can prove removal; a partial or unchanged page cannot.
export function wasRemovedFromPages(
  path: string,
  before: Record<string, FilePageResource>,
  after: Record<string, FilePageResource>,
): boolean {
  if (path === ROOT_NODE) return false;
  for (let child = path; child; ) {
    const slash = child.lastIndexOf("/");
    const parent = slash < 0 ? "" : child.slice(0, slash);
    const page = after[parent];
    if (page && page !== before[parent] && page.nextOffset === null
      && !page.entries.some((entry) => entry.relativePath === child)) return true;
    child = parent;
  }
  return false;
}
