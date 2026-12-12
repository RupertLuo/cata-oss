import { describe, expect, it } from "vitest";
import { curvePath, indicators } from "./indicators";
import type { MarketBar } from "../../local-backend/selected-channel/home/market";
const bars = (closes: number[]): MarketBar[] =>
  closes.map((close, i) => ({
    time: String(i),
    open: close,
    high: close,
    low: close,
    close,
    volume: 10,
    amount: 100,
  }));
describe("local technical indicators", () => {
  it("uses population deviation for BOLL20 and leaves warmup empty", () => {
    const result = indicators(
      bars(Array.from({ length: 20 }, (_, i) => i + 1)),
    );
    expect(result.ma5[3]).toBeNull();
    expect(result.ma5[4]).toBe(3);
    expect(result.ma20[19]).toBe(10.5);
    expect(result.upper[19]).toBeCloseTo(10.5 + 2 * Math.sqrt(33.25), 10);
    expect(result.lower[19]).toBeCloseTo(10.5 - 2 * Math.sqrt(33.25), 10);
    expect(result.upper.slice(0, 19).every((v) => v === null)).toBe(true);
  });
  it("matches Wilder RSI14 seed against a reference example", () => {
    const result = indicators(
      bars([
        44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08,
        45.89, 46.03, 45.61, 46.28, 46.28, 46.0,
      ]),
    );
    expect(result.rsi[13]).toBeNull();
    expect(result.rsi[14]).toBeCloseTo(70.4641, 4);
    expect(result.rsi[15]).toBeCloseTo(66.2496, 4);
  });
  it("handles flat, rising and falling prices without infinities", () => {
    const flat = indicators(bars(Array(60).fill(100)));
    expect(flat.hist[32]).toBeNull();
    expect(flat.hist[33]).toBe(0);
    expect(flat.dif[59]).toBe(0);
    expect(flat.k[59]).toBe(50);
    expect(flat.d[59]).toBe(50);
    expect(flat.j[59]).toBe(50);
    expect(flat.rsi[59]).toBe(50);
    expect(
      indicators(bars(Array.from({ length: 60 }, (_, i) => 100 + i))).rsi[59],
    ).toBe(100);
    expect(
      indicators(bars(Array.from({ length: 60 }, (_, i) => 100 - i))).rsi[59],
    ).toBe(0);
  });
  it("does not derive KDJ from point quotes without minute highs and lows", () => {
    const result = indicators(
      bars(Array.from({ length: 60 }, (_, i) => 100 + i)).map((b) => ({
        ...b,
        open: null,
        high: null,
        low: null,
      })),
    );
    expect(result.k.every((v) => v === null)).toBe(true);
    expect(result.d.every((v) => v === null)).toBe(true);
    expect(result.j.every((v) => v === null)).toBe(true);
    expect(result.ma5[59]).toBe(157);
    expect(result.rsi[59]).toBe(100);
  });
  it("preserves input and never connects missing curve segments", () => {
    const data = bars([1, 2, 3]);
    const copy = structuredClone(data);
    indicators(data);
    expect(data).toEqual(copy);
    expect(
      curvePath(
        [null, 1, 2, null, 3],
        (i) => i,
        (v) => v,
      ),
    ).toBe(" M1,1 L2,2  M4,3");
    expect(indicators([]).ma5).toEqual([]);
  });
});
