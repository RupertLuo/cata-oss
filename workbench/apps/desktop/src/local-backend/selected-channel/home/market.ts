export interface MarketSymbol {
  code: string;
  name: string;
}
export interface MarketWatchlist {
  revision: number;
  symbols: MarketSymbol[];
}
export interface MarketBar {
  time: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  volume: number;
  amount: number | null;
}
export interface MarketSeries {
  code: string;
  interval: "day" | "minute";
  bars: MarketBar[];
  fetchedAt: number;
  currency: "CNY" | "HKD";
  source: string;
}
export const validMarketCode = (code: string) =>
  /^(?:\d{6}\.(?:SH|SZ|BJ)|\d{5}\.HK)$/.test(code);
const invalid = (): never => {
  throw new Error("Invalid market response");
};
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : invalid();
const str = (v: unknown, max = 80): string =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : invalid();
const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : invalid();
export function decodeMarketWatchlist(value: unknown): MarketWatchlist {
  const v = obj(value);
  const revision = num(v.revision);
  if (
    !Number.isSafeInteger(revision) ||
    !Array.isArray(v.symbols) ||
    v.symbols.length > 100
  )
    invalid();
  const seen = new Set<string>();
  const symbols = (v.symbols as unknown[]).map((item) => {
    const s = obj(item),
      code = str(s.code);
    if (!validMarketCode(code) || seen.has(code)) invalid();
    seen.add(code);
    return { code, name: str(s.name, 60) };
  });
  return { revision, symbols };
}
export function decodeMarketSeries(value: unknown): MarketSeries {
  const v = obj(value),
    code = str(v.code);
  if (
    !validMarketCode(code) ||
    !["day", "minute"].includes(String(v.interval)) ||
    !["CNY", "HKD"].includes(String(v.currency)) ||
    !Array.isArray(v.bars) ||
    v.bars.length > 2000
  )
    invalid();
  let previous = "";
  const bars = (v.bars as unknown[]).map((item) => {
    const b = obj(item),
      time = str(b.time, 24);
    if (
      time <= previous ||
      !(
        v.interval === "day"
          ? /^\d{8}$/
          : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
      ).test(time)
    )
      invalid();
    previous = time;
    return {
      time,
      open: v.interval === "minute" && b.open === null ? null : num(b.open),
      high: v.interval === "minute" && b.high === null ? null : num(b.high),
      low: v.interval === "minute" && b.low === null ? null : num(b.low),
      close: num(b.close),
      volume: num(b.volume),
      amount: b.amount === null ? null : num(b.amount),
    };
  });
  return {
    code,
    interval: v.interval as MarketSeries["interval"],
    currency: v.currency as MarketSeries["currency"],
    source: str(v.source),
    fetchedAt: num(v.fetchedAt),
    bars,
  };
}

export function decodeMarketSearch(value: unknown): MarketSymbol[] {
  if (!Array.isArray(value) || value.length > 10) invalid();
  return decodeMarketWatchlist({ revision: 0, symbols: value }).symbols;
}
