import { describe, expect, it } from "vitest";
import { aggregateBars, marketHours } from "./market-model";
import {
  decodeMarketSearch,
  decodeMarketSeries,
  decodeMarketWatchlist,
  type MarketBar,
} from "../../local-backend/selected-channel/home/market";
const bar = (time: string, close: number): MarketBar => ({
  time,
  open: close - 1,
  high: close + 2,
  low: close - 2,
  close,
  volume: 100,
  amount: 1000,
});
describe("market data correctness", () => {
  it("rejects malformed and oversized search result lists", () => {
    const symbol = { code: "00700.HK", name: "腾讯控股" };
    expect(decodeMarketSearch([symbol])).toEqual([symbol]);
    expect(() => decodeMarketSearch([symbol, symbol])).toThrow();
    expect(() => decodeMarketSearch([{ ...symbol, code: "00700" }])).toThrow();
    expect(() => decodeMarketSearch(Array(11).fill(symbol))).toThrow();
  });

  it("groups weeks across the year boundary and preserves OHLC and volume", () => {
    const bars = [
      bar("20251231", 10),
      bar("20260102", 12),
      bar("20260105", 11),
    ];
    expect(aggregateBars(bars, "week")).toEqual([
      {
        time: "20260102",
        open: 9,
        high: 14,
        low: 8,
        close: 12,
        volume: 200,
        amount: 2000,
      },
      bars[2],
    ]);
    expect(aggregateBars(bars, "month").map((b) => b.volume)).toEqual([
      100, 200,
    ]);
    expect(bars[0].volume).toBe(100);
  });
  it("shows the latest session separately from all five trading days", () => {
    const bars = [
      bar("2026-09-07 09:30:00", 10),
      bar("2026-09-11 09:30:00", 11),
      bar("2026-09-11 09:31:00", 12),
    ];
    expect(aggregateBars(bars, "minute")).toEqual(bars.slice(1));
    expect(aggregateBars(bars, "five-day")).toEqual(bars);
    const data = {
      code: "00700.HK",
      interval: "minute",
      currency: "HKD",
      source: "腾讯证券",
      fetchedAt: 123,
      bars: [{ ...bars[0], open: null, high: null, low: null, amount: null }],
    };
    expect(decodeMarketSeries(data).bars[0]).toMatchObject({
      open: null,
      high: null,
      low: null,
      amount: null,
    });
    expect(
      aggregateBars(
        [{ ...bar("20260910", 10), amount: null }, bar("20260911", 12)],
        "week",
      )[0].amount,
    ).toBeNull();
    expect(() =>
      decodeMarketSeries({
        ...data,
        interval: "day",
        bars: [{ ...bar("20260911", 12), open: null }],
      }),
    ).toThrow();
  });
  it("uses Shanghai time, lunch breaks and distinct HK hours", () => {
    expect(marketHours("600519.SH", new Date("2026-09-11T03:45:00Z"))).toBe(
      false,
    );
    expect(marketHours("00700.HK", new Date("2026-09-11T03:45:00Z"))).toBe(
      true,
    );
    expect(marketHours("00700.HK", new Date("2026-09-12T02:00:00Z"))).toBe(
      false,
    );
  });
  it("rejects duplicate watchlist members and malformed chart records", () => {
    const symbol = { code: "00700.HK", name: "腾讯控股" };
    expect(() =>
      decodeMarketWatchlist({ revision: 1, symbols: [symbol, symbol] }),
    ).toThrow();
    const series = {
      code: "00700.HK",
      interval: "day",
      currency: "HKD",
      source: "Tushare / hk_daily",
      fetchedAt: 123,
      bars: [bar("20260911", 100)],
    };
    expect(decodeMarketSeries(series).bars).toHaveLength(1);
    expect(() =>
      decodeMarketSeries({ ...series, bars: [...series.bars, ...series.bars] }),
    ).toThrow();
    expect(() =>
      decodeMarketSeries({
        ...series,
        bars: [{ ...series.bars[0], volume: Infinity }],
      }),
    ).toThrow();
  });
});
