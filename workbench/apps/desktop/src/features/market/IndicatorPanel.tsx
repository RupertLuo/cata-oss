import type { MarketBar } from "../../local-backend/selected-channel/home/market";
import { curvePath, type Curve, type IndicatorValues } from "./indicators";
import { compact, price } from "./market-model";
export type SubIndicator = "volume" | "macd" | "kdj" | "rsi";
export const indicatorLabels: Record<SubIndicator, string> = {
  volume: "成交量",
  macd: "MACD",
  kdj: "KDJ",
  rsi: "RSI",
};
export function subCurves(
  values: IndicatorValues,
  kind: SubIndicator,
): { name: string; curve: Curve; color: string }[] {
  if (kind === "macd")
    return [
      { name: "DIF", curve: values.dif, color: "var(--market-i1)" },
      { name: "DEA", curve: values.dea, color: "var(--market-i2)" },
    ];
  if (kind === "kdj")
    return [
      { name: "K", curve: values.k, color: "var(--market-i1)" },
      { name: "D", curve: values.d, color: "var(--market-i2)" },
      { name: "J", curve: values.j, color: "var(--market-i3)" },
    ];
  if (kind === "rsi")
    return [{ name: "RSI14", curve: values.rsi, color: "var(--market-i3)" }];
  return [];
}
export function IndicatorPanel({
  bars,
  values,
  kind,
  x,
}: {
  bars: MarketBar[];
  values: IndicatorValues;
  kind: SubIndicator;
  x: (i: number) => number;
}) {
  const curves = subCurves(values, kind),
    numbers = curves.flatMap((c) =>
      c.curve.filter((n): n is number => n !== null),
    );
  if (kind === "macd")
    numbers.push(...values.hist.filter((n): n is number => n !== null));
  let min = kind === "volume" ? 0 : Math.min(0, ...numbers),
    max =
      kind === "volume"
        ? Math.max(1, ...bars.map((b) => b.volume))
        : Math.max(0, ...numbers);
  if (kind === "rsi") {
    min = 0;
    max = 100;
  } else if (kind === "kdj") {
    min = Math.min(0, min);
    max = Math.max(100, max);
  }
  const range = Math.max(max - min, 0.001);
  if (kind === "macd") {
    min -= range * 0.08;
    max += range * 0.08;
  }
  const y = (n: number) => 262 + ((max - n) / Math.max(max - min, 0.001)) * 76;
  // Two SVG paths instead of one DOM node per minute, including five-day histories.
  const volumePaths: Record<string, string[]> = { rise: [], fall: [] };
  if (kind === "volume")
    bars.forEach((bar, i) => {
      const width = Math.max(0.35, 440 / bars.length);
      const height = Math.max(0, y(0) - y(bar.volume));
      if (height === 0) return;
      const direction =
        bar.close >= (bar.open ?? bars[Math.max(0, i - 1)].close)
          ? "rise"
          : "fall";
      volumePaths[direction].push(
        `M${x(i) - width / 2},${y(bar.volume)}h${width}v${height}h${-width}Z`,
      );
    });
  return (
    <g aria-label={`${indicatorLabels[kind]}指标副图`}>
      {[min, max].map((v, i) => (
        <g key={i}>
          <line
            x1="12"
            x2="640"
            y1={y(v)}
            y2={y(v)}
            className="market-grid-line"
          />
          <text x="650" y={y(v) + 4}>
            {kind === "volume" ? compact(v) : price(v)}
          </text>
        </g>
      ))}
      {kind === "volume"
        ? Object.entries(volumePaths).map(([direction, paths]) => (
            <path
              key={direction}
              d={paths.join(" ")}
              className={`market-${direction}`}
              fill="currentColor"
              opacity=".6"
            />
          ))
        : null}
      {kind === "macd" ? (
        <>
          <line
            x1="12"
            x2="640"
            y1={y(0)}
            y2={y(0)}
            className="market-grid-line"
          />
          {values.hist.map((v, i) =>
            v === null ? null : (
              <rect
                key={i}
                x={x(i) - Math.max(1, 220 / bars.length)}
                y={Math.min(y(0), y(v))}
                width={Math.max(2, 440 / bars.length)}
                height={Math.max(1, Math.abs(y(v) - y(0)))}
                className={v >= 0 ? "market-rise" : "market-fall"}
                fill="currentColor"
                opacity=".6"
              />
            ),
          )}
        </>
      ) : null}
      {(kind === "rsi" ? [30, 70] : kind === "kdj" ? [20, 80] : []).map((v) => (
        <line
          key={v}
          x1="12"
          x2="640"
          y1={y(v)}
          y2={y(v)}
          className="market-grid-line"
          strokeDasharray="3 3"
        />
      ))}
      {curves.map((c) => (
        <path
          key={c.name}
          data-indicator={c.name}
          d={curvePath(c.curve, x, y)}
          fill="none"
          stroke={c.color}
          strokeWidth="1.4"
        />
      ))}
      {kind !== "volume" && !numbers.length ? (
        <text x="280" y="301">
          历史数据不足，暂不计算
        </text>
      ) : null}
    </g>
  );
}
