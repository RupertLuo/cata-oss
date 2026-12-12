import type { MarketBar } from "../../local-backend/selected-channel/home/market";
export type Curve = (number | null)[];
// Periods count bars of the selected timeframe. Compute on all loaded bars before
// selecting the visible window, so panning/cropping cannot reseed recursive indicators.
export function sma(values: number[], period: number): Curve {
  let sum = 0;
  return values.map((v, i) => {
    sum += v;
    if (i >= period) sum -= values[i - period];
    return i + 1 < period ? null : sum / period;
  });
}
function ema(values: number[], period: number): number[] {
  let previous = values[0] ?? 0;
  const alpha = 2 / (period + 1);
  return values.map((value) => (previous += alpha * (value - previous)));
}
export function indicators(bars: MarketBar[]) {
  const closes = bars.map((b) => b.close);
  const ma5 = sma(closes, 5),
    ma10 = sma(closes, 10),
    ma20 = sma(closes, 20);
  const upper: Curve = [],
    lower: Curve = [];
  closes.forEach((_, i) => {
    const mid = ma20[i];
    if (mid === null) {
      upper.push(null);
      lower.push(null);
      return;
    }
    const variance =
      closes.slice(i - 19, i + 1).reduce((sum, c) => sum + (c - mid) ** 2, 0) /
      20;
    const deviation = 2 * Math.sqrt(variance);
    upper.push(mid + deviation);
    lower.push(mid - deviation);
  });
  const fast = ema(closes, 12),
    slow = ema(closes, 26),
    diff = fast.map((n, i) => n - slow[i]),
    signal = ema(diff, 9);
  // EMA seed: first close. Suppress the 26+9-2 initial warmup bars.
  const dif: Curve = diff.map((v, i) => (i < 33 ? null : v)),
    dea: Curve = signal.map((v, i) => (i < 33 ? null : v)),
    hist: Curve = diff.map((v, i) => (i < 33 ? null : 2 * (v - signal[i])));
  let gain = 0,
    loss = 0;
  const rsi: Curve = closes.map(() => null);
  for (let i = 1; i < closes.length; i++) {
    const delta = closes[i] - closes[i - 1],
      up = Math.max(delta, 0),
      down = Math.max(-delta, 0);
    if (i <= 14) {
      gain += up / 14;
      loss += down / 14;
    } else {
      gain = (gain * 13 + up) / 14;
      loss = (loss * 13 + down) / 14;
    }
    if (i >= 14)
      rsi[i] =
        loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);
  }
  let previousK = 50,
    previousD = 50;
  const k: Curve = [],
    d: Curve = [],
    j: Curve = [];
  bars.forEach((b, i) => {
    if (
      i < 8 ||
      bars.slice(i - 8, i + 1).some((v) => v.high === null || v.low === null)
    ) {
      k.push(null);
      d.push(null);
      j.push(null);
      return;
    }
    const window = bars.slice(i - 8, i + 1);
    // HK reported highs/lows may exclude auction open/close; include both endpoints.
    const high = Math.max(
        ...window.map((v) =>
          Math.max(v.high ?? v.close, v.open ?? v.close, v.close),
        ),
      ),
      low = Math.min(
        ...window.map((v) =>
          Math.min(v.low ?? v.close, v.open ?? v.close, v.close),
        ),
      );
    const rsv = high === low ? 50 : (100 * (b.close - low)) / (high - low);
    previousK = (2 * previousK + rsv) / 3;
    previousD = (2 * previousD + previousK) / 3;
    k.push(previousK);
    d.push(previousD);
    j.push(3 * previousK - 2 * previousD);
  });
  return { ma5, ma10, ma20, upper, lower, dif, dea, hist, rsi, k, d, j };
}
export type IndicatorValues = ReturnType<typeof indicators>;
export function curvePath(
  values: Curve,
  x: (i: number) => number,
  y: (v: number) => number,
): string {
  let drawing = false;
  return values
    .map((value, i) => {
      if (value === null) {
        drawing = false;
        return "";
      }
      const command = drawing ? "L" : "M";
      drawing = true;
      return `${command}${x(i)},${y(value)}`;
    })
    .join(" ");
}
