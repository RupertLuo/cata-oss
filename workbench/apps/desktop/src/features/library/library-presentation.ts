import type { TransferStationItem } from "../../local-backend/transfer-station";

export type LibraryTab = "readlist" | "favorites";
export type ChangeAction = "favorite" | "unfavorite" | "removeReadlist";
export const sourceLabels = {
  file: "本地文件",
  brokerReport: "研究仓库",
  wechat: "公众号",
  rss: "RSS",
  followedCompany: "关注企业",
};
export function libraryType(item: TransferStationItem): string {
  if (item.sourceKind === "wechat" || item.sourceKind === "rss") return "链接";
  if (item.sourceKind === "brokerReport" || /\.pdf$/i.test(item.title))
    return "PDF";
  if (/\.(xlsx?|csv|tsv)$/i.test(item.title)) return "表格";
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(item.title)) return "图片";
  return "文档";
}
export function wouldDelete(
  item: TransferStationItem,
  action: ChangeAction,
): boolean {
  return action === "removeReadlist"
    ? item.favoritedAt == null
    : action === "unfavorite" && item.inReadlist === false;
}
export function readPreference(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
export function storePreference(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Presentation preferences may be unavailable. */
  }
}
