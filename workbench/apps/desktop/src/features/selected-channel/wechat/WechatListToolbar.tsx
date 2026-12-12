import { SlidersHorizontal } from "lucide-react";

import type {
  WechatAccountResource,
  WechatArticleFilters,
  WechatCategoryResource,
  WechatRefreshStatusResource,
} from "../../../local-backend/selected-channel/wechat";
import { WechatArticleFilters as ArticleFilters } from "./WechatArticleFilters";
import { WechatRefreshStatus } from "./WechatRefreshStatus";

export interface WechatListToolbarProps {
  accounts: WechatAccountResource[];
  catchingUp: boolean;
  categories: WechatCategoryResource[];
  filters: WechatArticleFilters;
  lastUpdate: number | null;
  refreshStatus: WechatRefreshStatusResource;
  configurationDisabled: boolean;
  onConfigure(): void;
  onFiltersChange(filters: WechatArticleFilters): void;
}

export function WechatListToolbar(props: WechatListToolbarProps) {
  return (
    <div aria-label="微信公众号文章工具栏" className="wechat-list-toolbar" role="toolbar">
      <ArticleFilters
        accounts={props.accounts}
        categories={props.categories}
        filters={props.filters}
        onChange={props.onFiltersChange}
      />
      <div className="wechat-list-actions">
        <WechatRefreshStatus
          accounts={props.accounts}
          catchingUp={props.catchingUp}
          lastUpdate={props.lastUpdate}
          status={props.refreshStatus}
        />
        <button
          className="secondary-button"
          disabled={props.configurationDisabled}
          onClick={props.onConfigure}
          type="button"
        >
          <SlidersHorizontal aria-hidden="true" size={16} />
          订阅公众号
        </button>
      </div>
    </div>
  );
}
