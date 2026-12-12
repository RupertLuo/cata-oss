import type {
  MarketBar,
  MarketSymbol,
} from "../../local-backend/selected-channel/home/market";
import type { FeedEvent } from "../../local-backend/selected-channel/home/feed";
export type ChartPeriod = "minute" | "five-day" | "day" | "week" | "month";
export function aggregateBars(
  bars: MarketBar[],
  period: ChartPeriod,
): MarketBar[] {
  if (period === "day" || period === "five-day") return bars;
  if (period === "minute") {
    const date = bars.at(-1)?.time.slice(0, 10);
    return bars.filter((bar) => bar.time.slice(0, 10) === date);
  }
  const buckets = new Map<string, MarketBar>();
  for (const bar of bars) {
    const date = new Date(
      `${bar.time.slice(0, 4)}-${bar.time.slice(4, 6)}-${bar.time.slice(6, 8)}T00:00:00Z`,
    );
    if (!Number.isFinite(date.getTime())) continue;
    if (period === "week")
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const key =
      period === "month"
        ? bar.time.slice(0, 6)
        : date.toISOString().slice(0, 10);
    const prev = buckets.get(key);
    buckets.set(
      key,
      prev
        ? {
            ...prev,
            time: bar.time,
            high:
              prev.high === null || bar.high === null
                ? null
                : Math.max(prev.high, bar.high),
            low:
              prev.low === null || bar.low === null
                ? null
                : Math.min(prev.low, bar.low),
            close: bar.close,
            volume: prev.volume + bar.volume,
            amount:
              prev.amount === null || bar.amount === null
                ? null
                : prev.amount + bar.amount,
          }
        : { ...bar },
    );
  }
  return [...buckets.values()];
}
export function relatedEvents(
  events: FeedEvent[],
  symbol: MarketSymbol,
): FeedEvent[] {
  const names = [
    symbol.name,
    symbol.name.replace(/(?:控股|集团|股份|有限公司|-W|-SW)$/g, ""),
  ].filter((s) => s.length >= 2);
  return events
    .filter((e) =>
      names.some((n) =>
        [e.title, ...e.sources.map((s) => s.title)].some((t) => t.includes(n)),
      ),
    )
    .slice(0, 12);
}
export function marketHours(code: string, now = new Date()): boolean {
  const local = new Date(now.getTime() + 8 * 3600000),
    day = local.getUTCDay(),
    minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (day === 0 || day === 6) return false;
  return (
    (minute >= 570 && minute <= (code.endsWith(".HK") ? 720 : 690)) ||
    (minute >= 780 && minute <= (code.endsWith(".HK") ? 970 : 910))
  );
}
export function marketError(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : "";
  if (code === "market_auth_unavailable")
    return "行情账号授权暂不可用，请重新登录或稍后刷新。自选股可以正常保存。";
  if (code === "market_credentials_unavailable")
    return "行情服务尚未配置，暂时无法获取报价。自选股可以正常保存。";
  if (code === "market_rate_limited_hour")
    return "行情服务的小时额度已用尽，已暂停请求，请一小时后再试。";
  if (code === "market_rate_limited")
    return "行情请求已达到服务频次限制，请至少等待一分钟后刷新。";
  if (code === "market_permission_denied")
    return "当前行情账号未开通此数据集权限，请切换日 K 查看历史行情。";
  if (code === "market_provider_rejected")
    return "此行情接口暂不可用，请检查数据权限或请求额度。可切换日 K 查看历史行情。";
  if (code === "market_watchlist_conflict")
    return "自选股已在其他页面更新，请刷新后重试。";
  return "行情暂时无法加载，请稍后重试。";
}
export const price = (n: number | null | undefined) =>
  n == null
    ? "—"
    : n.toLocaleString("zh-CN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 3,
      });
export const compact = (n: number | null | undefined) =>
  n == null
    ? "—"
    : n >= 1e8
      ? `${(n / 1e8).toFixed(2)} 亿`
      : n >= 1e4
        ? `${(n / 1e4).toFixed(2)} 万`
        : price(n);
