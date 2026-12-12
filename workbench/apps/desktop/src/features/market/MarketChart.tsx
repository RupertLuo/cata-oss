import { useId, useMemo, useState } from "react";
import type { MarketBar } from "../../local-backend/selected-channel/home/market";
import {
  aggregateBars,
  compact,
  price,
  type ChartPeriod,
} from "./market-model";
import {
  indicators,
  curvePath,
  type Curve,
  type IndicatorValues,
} from "./indicators";
import {
  IndicatorPanel,
  subCurves,
  indicatorLabels,
  type SubIndicator,
} from "./IndicatorPanel";
export function MarketChart({
  bars,
  period,
  currency,
}: {
  bars: MarketBar[];
  period: ChartPeriod;
  currency: string;
}) {
  const id = useId().replace(/:/g, ""),
    [hover, setHover] = useState<number | null>(null);
  const [overlay, setOverlay] = useState<"ma" | "boll" | "none">("ma");
  const [selectedSub, setSub] = useState<SubIndicator>("volume");
  const isMinute = period === "minute" || period === "five-day";
  const calculated = useMemo(() => {
    const all = aggregateBars(bars, period),
      count = period === "five-day" ? 2000 : period === "minute" ? 400 : 100;
    const full = indicators(all);
    const values = Object.fromEntries(
      Object.entries(full).map(([key, value]) => [key, value.slice(-count)]),
    ) as IndicatorValues;
    return { visible: all.slice(-count), values };
  }, [bars, period]);
  const { visible, values } = calculated;
  const hasExtrema = visible.every((b) => b.high !== null && b.low !== null);
  const sub = selectedSub === "kdj" && !hasExtrema ? "volume" : selectedSub;
  const overlays: { name: string; curve: Curve; color: string }[] =
    overlay === "ma"
      ? [
          { name: "MA5", curve: values.ma5, color: "var(--market-i1)" },
          { name: "MA10", curve: values.ma10, color: "var(--market-i2)" },
          { name: "MA20", curve: values.ma20, color: "var(--market-i3)" },
        ]
      : overlay === "boll"
        ? [
            { name: "BOLL20", curve: values.ma20, color: "var(--market-i1)" },
            { name: "UP", curve: values.upper, color: "var(--market-i2)" },
            { name: "LOW", curve: values.lower, color: "var(--market-i3)" },
          ]
        : [];
  const extra = overlays.flatMap((c) =>
    c.curve.filter((n): n is number => n !== null),
  );
  if (!visible.length)
    return (
      <div className="market-chart-empty">
        暂无此周期行情。休市、停牌或尚未发布数据时可能为空。
      </div>
    );
  const low = Math.min(
      ...extra,
      ...visible.map((b) =>
        Math.min(b.low ?? b.close, b.open ?? b.close, b.close),
      ),
    ),
    high = Math.max(
      ...extra,
      ...visible.map((b) =>
        Math.max(b.high ?? b.close, b.open ?? b.close, b.close),
      ),
    ),
    padding = Math.max((high - low) * 0.08, high * 0.002, 0.01),
    min = low - padding,
    max = high + padding;
  const x = (i: number) => 12 + ((i + 0.5) / visible.length) * 628,
    y = (v: number) => 18 + ((max - v) / (max - min)) * 212,
    maxVolume = Math.max(1, ...visible.map((b) => b.volume));
  const focus =
    visible[
      hover === null ? visible.length - 1 : Math.min(hover, visible.length - 1)
    ];
  const time = (b: MarketBar) =>
    isMinute
      ? period === "five-day"
        ? `${b.time.slice(5, 10)} ${b.time.slice(11, 16)}`
        : b.time.slice(11, 16)
      : `${b.time.slice(0, 4)}/${b.time.slice(4, 6)}/${b.time.slice(6, 8)}`;
  return (
    <div className="market-chart-wrap">
      <div className="market-indicator-controls">
        <div role="group" aria-label="主图指标">
          {(["none", "ma", "boll"] as const).map((v, i) => (
            <button
              key={v}
              aria-pressed={overlay === v}
              onClick={() => setOverlay(v)}
            >
              {["无指标", "MA 均线", "BOLL 布林带"][i]}
            </button>
          ))}
        </div>
        <div role="group" aria-label="副图指标">
          {(["volume", "macd", "kdj", "rsi"] as const).map((v) => (
            <button
              key={v}
              aria-pressed={sub === v}
              disabled={v === "kdj" && !hasExtrema}
              title={
                v === "kdj" && !hasExtrema
                  ? "数据源未提供分钟高低价，无法计算 KDJ"
                  : undefined
              }
              onClick={() => setSub(v)}
            >
              {indicatorLabels[v]}
            </button>
          ))}
        </div>
      </div>
      <div className="market-chart-readout">
        <span>{time(focus)}</span>
        <span>开 {price(focus.open)}</span>
        <span>高 {price(focus.high)}</span>
        <span>低 {price(focus.low)}</span>
        <span>收 {price(focus.close)}</span>
        <span>量 {compact(focus.volume)} 股</span>
      </div>
      <div className="market-indicator-legend">
        {[...overlays, ...subCurves(values, sub)].map((c) => (
          <span key={c.name} style={{ color: c.color }}>
            {c.name}{" "}
            {price(
              c.curve[
                hover === null
                  ? visible.length - 1
                  : Math.min(hover, visible.length - 1)
              ] ?? undefined,
            )}
          </span>
        ))}
        {sub === "macd" ? (
          <span>MACD(12,26,9) · 柱值 2×(DIF−DEA)</span>
        ) : sub === "kdj" ? (
          <span>KDJ(9,3,3)</span>
        ) : null}
      </div>
      <svg
        className="market-chart"
        viewBox="0 0 710 370"
        preserveAspectRatio="xMinYMin meet"
        role="img"
        aria-label={`${period === "five-day" ? "五日分时" : isMinute ? "分时" : "K线"}图，价格单位${currency}，成交量单位股。${visible.length}条记录。`}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            setHover((v) =>
              Math.max(
                0,
                Math.min(
                  visible.length - 1,
                  (v ?? visible.length - 1) + (e.key === "ArrowLeft" ? -1 : 1),
                ),
              ),
            );
          }
        }}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect(),
            px = (e.clientX - r.left) / Math.min(r.width / 710, r.height / 370);
          setHover(
            Math.max(
              0,
              Math.min(
                visible.length - 1,
                Math.floor(((px - 12) / 628) * visible.length),
              ),
            ),
          );
        }}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="var(--market-line)" stopOpacity=".14" />
            <stop offset="1" stopColor="var(--market-line)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3, 4].map((i) => (
          <g key={i}>
            <line
              x1="12"
              x2="640"
              y1={18 + i * 53}
              y2={18 + i * 53}
              className="market-grid-line"
            />
            <text x="650" y={22 + i * 53}>
              {price(max - ((max - min) * i) / 4)}
            </text>
          </g>
        ))}
        {isMinute ? (
          <>
            {Array.from(new Set(visible.map((b) => b.time.slice(0, 10)))).map(
              (day) => {
                const points = visible
                  .map((bar, index) => ({ bar, index }))
                  .filter((p) => p.bar.time.startsWith(day));
                const first = points[0].index,
                  last = points.at(-1)!.index;
                const line = points
                  .map(
                    ({ bar, index }, i) =>
                      `${i ? "L" : "M"}${x(index)},${y(bar.close)}`,
                  )
                  .join(" ");
                return (
                  <g key={day}>
                    <path
                      d={`${line} L${x(last)},230 L${x(first)},230 Z`}
                      fill={`url(#${id})`}
                    />
                    <path
                      d={line}
                      fill="none"
                      stroke="var(--market-line)"
                      strokeWidth="1.8"
                    />
                    {first > 0 && (
                      <line
                        x1={x(first) - 1}
                        x2={x(first) - 1}
                        y1="18"
                        y2="342"
                        className="market-grid-line"
                      />
                    )}
                  </g>
                );
              },
            )}
            {visible.length === 1 ? (
              <circle
                cx={x(0)}
                cy={y(visible[0].close)}
                r="3"
                fill="var(--market-line)"
              />
            ) : null}
          </>
        ) : (
          visible.map((b, i) => (
            <g
              key={b.time}
              className={
                b.close >= (b.open ?? b.close) ? "market-rise" : "market-fall"
              }
            >
              <line
                x1={x(i)}
                x2={x(i)}
                y1={y(Math.max(b.high ?? b.close, b.open ?? b.close, b.close))}
                y2={y(Math.min(b.low ?? b.close, b.open ?? b.close, b.close))}
                stroke="currentColor"
              />
              <rect
                x={x(i) - Math.max(1, 220 / visible.length)}
                y={Math.min(y(b.open ?? b.close), y(b.close))}
                width={Math.max(2, 440 / visible.length)}
                height={Math.max(
                  1,
                  Math.abs(y(b.close) - y(b.open ?? b.close)),
                )}
                fill="currentColor"
              />
            </g>
          ))
        )}
        {overlays.map((c) => (
          <path
            key={c.name}
            data-indicator={c.name}
            d={curvePath(c.curve, x, y)}
            fill="none"
            stroke={c.color}
            strokeWidth="1.4"
          />
        ))}
        <IndicatorPanel bars={visible} values={values} kind={sub} x={x} />
        {[0, Math.floor((visible.length - 1) / 2), visible.length - 1]
          .filter((n, i, a) => a.indexOf(n) === i)
          .map((i) => (
            <text
              key={i}
              x={x(i)}
              y="364"
              textAnchor={
                i === 0 ? "start" : i === visible.length - 1 ? "end" : "middle"
              }
            >
              {time(visible[i])}
            </text>
          ))}

        {hover !== null ? (
          <line
            x1={x(Math.min(hover, visible.length - 1))}
            x2={x(Math.min(hover, visible.length - 1))}
            y1="18"
            y2="338"
            stroke="var(--cw-text-muted)"
            strokeDasharray="3 3"
          />
        ) : null}
      </svg>
      <p className="market-indicator-note">
        指标按当前周期计算；数据不足时留空。不复权价格在除权日可能跳变。
      </p>
    </div>
  );
}
