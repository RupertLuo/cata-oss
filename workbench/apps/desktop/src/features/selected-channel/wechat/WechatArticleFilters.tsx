import type {
  WechatAccountResource,
  WechatArticleFilters as Filters,
  WechatArticleSort,
  WechatCategoryResource,
  WechatDownloadState,
} from "../../../local-backend/selected-channel/wechat";
import { CatalystCombobox } from "../../../ui/components/combobox/CatalystCombobox";
import { CatalystSelect } from "../../../ui/components/select/CatalystSelect";

const DOWNLOAD_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "notDownloaded", label: "在线 · 未下载" },
  { value: "downloaded", label: "已下载" },
];
const SORT_OPTIONS = [
  { value: "publishedNewest", label: "发布时间：最新优先" },
  { value: "publishedOldest", label: "发布时间：最早优先" },
  { value: "discoveredNewest", label: "收录时间：最新优先" },
  { value: "discoveredOldest", label: "收录时间：最早优先" },
];

export function WechatArticleFilters({
  accounts,
  categories,
  filters,
  onChange,
}: {
  accounts: WechatAccountResource[];
  categories: WechatCategoryResource[];
  filters: Filters;
  onChange: (filters: Filters) => void;
}) {
  const update = (key: "categoryId" | "accountId" | "downloadState", value: string) => {
    const next = { ...filters };
    if (!value) delete next[key];
    else if (key === "categoryId") next.categoryId = value;
    else if (key === "accountId") next.accountId = value;
    else next.downloadState = value as WechatDownloadState;
    onChange(next);
  };
  return (
    <div className="wechat-filter-bar">
      <label>
        <span>分类</span>
        <CatalystSelect
          ariaLabel="按分类筛选"
          onValueChange={(value) => update("categoryId", value)}
          options={[
            { value: "", label: "全部分类" },
            ...categories
              .filter((category) => !category.hidden)
              .map((category) => ({
                value: category.categoryId,
                label: category.displayName,
              })),
          ]}
          value={filters.categoryId ?? ""}
        />
      </label>
      <label>
        <span>公众号</span>
        <CatalystCombobox
          ariaLabel="按公众号筛选"
          clearOnReselect
          emptyText="没有匹配公众号"
          onValueChange={(value) => update("accountId", value ?? "")}
          options={[
            { value: "", label: "全部公众号" },
            ...accounts
              .filter((account) => account.subscribed)
              .map((account) => ({
                value: account.accountId,
                label: account.nickname,
                searchText: `${account.alias} ${account.fakeid}`,
              })),
          ]}
          placeholder="全部公众号"
          value={filters.accountId ?? ""}
        />
      </label>
      <label>
        <span>状态</span>
        <CatalystSelect
          ariaLabel="按下载状态筛选"
          onValueChange={(value) => update("downloadState", value)}
          options={DOWNLOAD_OPTIONS}
          value={filters.downloadState ?? ""}
        />
      </label>
      <label>
        <span>排序</span>
        <CatalystSelect
          ariaLabel="文章排序"
          onValueChange={(value) => onChange({
            ...filters,
            sort: value as WechatArticleSort,
          })}
          options={SORT_OPTIONS}
          value={filters.sort ?? "publishedNewest"}
        />
      </label>
    </div>
  );
}
