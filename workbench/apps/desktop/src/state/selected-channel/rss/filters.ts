import type {
  RssCatalogResource,
  RssCategoryResource,
  RssSourceGroupResource,
} from "../../../local-backend/selected-channel/rss/contracts";

export function availableSourceGroups(
  catalog: RssCatalogResource | null,
): ReadonlySet<RssSourceGroupResource> {
  const available = new Set<RssSourceGroupResource>();
  for (const source of catalog?.sources ?? []) {
    if (source.active && source.sourceGroup !== null) available.add(source.sourceGroup);
  }
  return available;
}

export function categoriesForSourceGroup(
  catalog: RssCatalogResource | null,
  sourceGroup: RssSourceGroupResource | null,
): RssCategoryResource[] {
  if (catalog === null) return [];
  if (sourceGroup === null) return catalog.categories;

  const categories = new Map<string, RssCategoryResource>();
  for (const source of catalog.sources) {
    if (!source.active || source.sourceGroup !== sourceGroup) continue;
    const current = categories.get(source.category);
    categories.set(source.category, {
      category: source.category,
      sortOrder: Math.min(current?.sortOrder ?? source.sortOrder, source.sortOrder),
      sourceCount: (current?.sourceCount ?? 0) + 1,
    });
  }
  return [...categories.values()].sort((left, right) => (
    left.sortOrder - right.sortOrder || left.category.localeCompare(right.category)
  ));
}
