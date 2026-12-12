import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Layers,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  MarketSeries,
  MarketSymbol,
  MarketWatchlist,
} from "../../local-backend/selected-channel/home/market";
import { validMarketCode } from "../../local-backend/selected-channel/home/market";
import type {
  FeedEvent,
  FeedSource,
  HomeFeedResource,
} from "../../local-backend/selected-channel/home/feed";
import { MarketChart } from "./MarketChart";
import { MarketSearch } from "./MarketSearch";
import type { BrokerReportsBinding } from "../research-repository/broker-reports/binding";
import type { BrokerReportResource } from "../../local-backend/research-repository/broker-reports/contracts";
import { useRelatedReports } from "./useRelatedReports";
import { reportResearchContext } from "./related-reports";
const MarketReportReader = lazy(() => import("./MarketReportReader").then(module => ({ default: module.MarketReportReader })));
import {
  compact,
  marketError,
  marketHours,
  price,
  relatedEvents,
  type ChartPeriod,
} from "./market-model";
import { recordProductTelemetry } from "../../platform/product-telemetry";
import "./market.css";
export interface MarketActions {
  marketSearch?(query: string, signal?: AbortSignal): Promise<MarketSymbol[]>;
  marketWatchlist?(update?: MarketWatchlist): Promise<MarketWatchlist>;
  marketSeries?(
    code: string,
    interval: "day" | "minute",
    signal?: AbortSignal,
  ): Promise<MarketSeries>;
  readFeed?(signal?: AbortSignal): Promise<HomeFeedResource>;
}
const suggestions: MarketSymbol[] = [
  { code: "00700.HK", name: "腾讯控股" },
  { code: "300750.SZ", name: "宁德时代" },
  { code: "600519.SH", name: "贵州茅台" },
  { code: "01810.HK", name: "小米集团" },
];
export function MarketPage({
  actions,
  active,
  readOnly,
  onResearch,
  renderSource,
  brokerReports,
}: {
  brokerReports?: BrokerReportsBinding;
  actions: MarketActions;
  active: boolean;
  readOnly: boolean;
  onResearch: (prompt: string) => Promise<void>;
  renderSource?: (
    source: FeedSource,
    active: boolean,
    onBack: () => void,
  ) => ReactNode;
}) {
  const recordMarketTelemetry = useCallback((action: string) => {
    recordProductTelemetry({
      eventId: `market:${action}:${crypto.randomUUID()}`,
      module: "market",
      action,
      success: true,
    });
  }, []);
  const [watch, setWatch] = useState<MarketWatchlist | null>(null),
    [selected, setSelected] = useState<MarketSymbol | null>(null),
    [filter, setFilter] = useState("all"),
    [period, setPeriod] = useState<ChartPeriod>("day");
  const [source, setSource] = useState<FeedSource | null>(null);
  const [openReport, setOpenReport] = useState<BrokerReportResource | null>(null);
  const [relatedTab, setRelatedTab] = useState<"news" | "reports">("news");
  const reportLookup = useRelatedReports(selected, active && !source && !openReport, brokerReports?.actions.findReports);
  const reports = reportLookup.result?.reports ?? [];
  const [response, setData] = useState<MarketSeries | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [saving, setSaving] = useState(false),
    [adding, setAdding] = useState(false),
    [query, setQuery] = useState("");
  const [events, setEvents] = useState<FeedEvent[]>([]),
    [newsError, setNewsError] = useState(""),
    [revision, setRevision] = useState(0),
    [researching, setResearching] = useState(false);
  const generation = useRef(0),
    watchRead = useRef(0),
    saveInFlight = useRef(false),
    cache = useRef(new Map<string, MarketSeries>()),
    quoteReads = useRef(new Map<string, { at: number; revision: number }>()),
    [quoteErrors, setQuoteErrors] = useState<Record<string, string>>({}),
    [quotes, setQuotes] = useState<Record<string, MarketSeries>>({});
  const rememberQuote = useCallback((value: MarketSeries) => {
    quoteReads.current.set(value.code, { at: Date.now(), revision });
    setQuotes(old => ({ ...old, [value.code]: { ...value, bars: value.bars.slice(-2) } }));
    setQuoteErrors(old => ({ ...old, [value.code]: "" }));
  }, [revision]);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  useEffect(() => {
    if (!active) return;
    if (!actions.marketWatchlist) {
      setError("当前版本暂不支持行情服务，请更新应用。");
      return;
    }
    let cancelled = false;
    const read = ++watchRead.current;
    actions
      .marketWatchlist?.()
      .then((value) => {
        if (cancelled || read !== watchRead.current) return;
        setWatch(value);
        setSelected((current) =>
          current && value.symbols.some((s) => s.code === current.code)
            ? current
            : (value.symbols[0] ?? null),
        );
      })
      .catch((e) => {
        if (!cancelled && read === watchRead.current) setError(marketError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, active, revision]);
  const interval =
    period === "minute" || period === "five-day" ? "minute" : "day";
  const data =
    response?.code === selected?.code && response?.interval === interval
      ? response
      : null;
  const watchCodes = watch?.symbols.map(symbol => symbol.code).join(",") ?? "";
  useEffect(() => {
    const codes = new Set(watchCodes.split(","));
    for (const code of quoteReads.current.keys()) {
      if (!codes.has(code)) quoteReads.current.delete(code);
    }
    setQuotes(old => Object.fromEntries(Object.entries(old).filter(([code]) => codes.has(code))));
    setQuoteErrors(old => Object.fromEntries(Object.entries(old).filter(([code]) => codes.has(code))));
  }, [watchCodes]);
  useEffect(() => {
    if (!active || source || openReport || !watchCodes || !actions.marketSeries) return;
    let disposed = false;
    let running = false;
    let stopped = false;
    let pending: AbortController | undefined;
    const load = async () => {
      if (disposed || running || stopped || document.hidden) return;
      running = true;
      try {
        // One background read at a time; the selected chart has its own request.
        for (const code of watchCodes.split(",")) {
          if (disposed || document.hidden) break;
          if (code === selected?.code && interval === "day") continue;
          const cached = quoteReads.current.get(code);
          if (cached?.revision === revision && Date.now() - cached.at < 15 * 60_000) continue;
          const request = new AbortController();
          pending = request;
          try {
            const value = await actions.marketSeries!(code, "day", request.signal);
            if (disposed || request.signal.aborted) break;
            if (value.code !== code || value.interval !== "day") throw new Error("market_response_mismatch");
            rememberQuote(value);
          } catch (error) {
            if (disposed || request.signal.aborted) break;
            setQuoteErrors(old => ({ ...old, [code]: marketError(error) }));
            // Avoid walking the whole list after a shared authorization/limit failure.
            if (typeof error === "object" && error !== null && "code" in error &&
                ["market_credentials_unavailable", "market_auth_unavailable", "market_permission_denied", "market_rate_limited", "market_rate_limited_hour", "market_provider_rejected"].includes(String(error.code))) {
              stopped = true;
              setQuoteErrors(old => ({ ...old, ...Object.fromEntries(watchCodes.split(",").map(code => [code, marketError(error)])) }));
              break;
            }
          }
        }
      } finally {
        running = false;
        const wasAborted = pending?.signal.aborted;
        pending = undefined;
        if (wasAborted && !disposed && !document.hidden) void load();
      }
    };
    const visibility = () => {
      if (document.hidden) pending?.abort();
      else void load();
    };
    document.addEventListener("visibilitychange", visibility);
    void load();
    return () => {
      disposed = true;
      pending?.abort();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [actions, active, source, openReport, watchCodes, selected?.code, interval, revision, rememberQuote]);
  useEffect(() => {
    if (!active || source || openReport || !selected || !actions.marketSeries) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let pending: AbortController | undefined;
    let allowPolling = true;
    const key = `${selected.code}:${interval}`;
    setData(cache.current.get(key) ?? null);
    setError("");
    const schedule = () => {
      if (
        interval !== "minute" ||
        !allowPolling ||
        abort.signal.aborted ||
        document.hidden
      )
        return;
      timer = setTimeout(() => {
        if (marketHours(selected.code)) void load();
        else schedule(); // A local clock check resumes after lunch; no off-session API polling.
      }, 60000);
    };
    const load = async () => {
      if (abort.signal.aborted || document.hidden || running) return;
      running = true;
      const request = new AbortController();
      pending = request;
      setBusy(true);
      try {
        const value = await actions.marketSeries!(
          selected.code,
          interval,
          request.signal,
        );
        if (abort.signal.aborted || request.signal.aborted) return;
        if (value.code !== selected.code || value.interval !== interval)
          throw new Error("market_response_mismatch");
        cache.current.set(key, value);
        if (cache.current.size > 24)
          cache.current.delete(cache.current.keys().next().value!);
        setData(value);
        if (interval === "day") rememberQuote(value);
        setError("");
      } catch (e) {
        if (abort.signal.aborted || request.signal.aborted) return;
        if (interval === "day") setQuoteErrors(old => ({ ...old, [selected.code]: marketError(e) }));
        if (
          typeof e === "object" &&
          e !== null &&
          "code" in e &&
          [
            "market_credentials_unavailable",
            "market_auth_unavailable",
            "market_permission_denied",
            "market_rate_limited_hour",
            "market_provider_rejected",
          ].includes(String(e.code))
        )
          allowPolling = false;
        if (!abort.signal.aborted) setError(marketError(e));
      } finally {
        running = false;
        pending = undefined;
        if (!abort.signal.aborted) {
          setBusy(false);
          if (request.signal.aborted && !document.hidden) void load();
          else schedule();
        }
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (document.hidden) pending?.abort();
      else if (allowPolling) void load();
    };
    document.addEventListener("visibilitychange", visibility);
    void load();
    return () => {
      abort.abort();
      pending?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [actions, active, source, openReport, selected, interval, revision, rememberQuote]);
  useEffect(() => {
    if (!active || !actions.readFeed) return;
    const abort = new AbortController();
    actions
      .readFeed(abort.signal)
      .then((feed) => {
        if (!abort.signal.aborted) {
          setEvents(feed.events);
          setNewsError("");
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setNewsError("关联资讯暂不可用");
      });
    return () => abort.abort();
  }, [actions, active, revision]);
  const save = useCallback(
    async (symbols: MarketSymbol[], selectCode?: string) => {
      if (
        !watch ||
        !actions.marketWatchlist ||
        saveInFlight.current ||
        readOnly ||
        !active
      )
        return;
      const owner = generation.current;
      saveInFlight.current = true;
      watchRead.current++;
      setSaving(true);
      try {
        const next = await actions.marketWatchlist({ ...watch, symbols });
        if (owner !== generation.current) return;
        setWatch(next);
        setQuotes((old) =>
          Object.fromEntries(
            Object.entries(old).filter(([code]) =>
              next.symbols.some((s) => s.code === code),
            ),
          ),
        );
        setSelected((current) =>
          selectCode
            ? (next.symbols.find((s) => s.code === selectCode) ?? null)
            : current && next.symbols.some((s) => s.code === current.code)
              ? current
              : (next.symbols[0] ?? null),
        );
        setAdding(false);
        if (selectCode) {
          setFilter("all");
          setQuery("");
        }
        setError("");
      } catch (e) {
        if (owner === generation.current) setError(marketError(e));
      } finally {
        if (owner === generation.current) {
          saveInFlight.current = false;
          setSaving(false);
        }
      }
    },
    [watch, actions, saving, readOnly, active],
  );
  const add = (symbol: MarketSymbol) => {
    if (!validMarketCode(symbol.code) || !symbol.name.trim()) {
      setError("请输入证券代码及名称，例如 00700.HK、腾讯控股。");
      return;
    }
    if (watch?.symbols.some((s) => s.code === symbol.code)) {
      setSelected(symbol);
      setAdding(false);
      return;
    }
    void save([...(watch?.symbols ?? []), symbol], symbol.code);
  };
  const last = data?.bars.at(-1),
    prev = data?.bars.at(-2),
    change =
      interval === "day" && last && prev && prev.close > 0
        ? (last.close / prev.close - 1) * 100
        : null;
  const news = selected ? relatedEvents(events, selected) : [];
  const research = async () => {
    if (!selected || researching || readOnly) return;
    const owner = generation.current;
    setResearching(true);
    try {
      await onResearch(
        `请研究 ${selected.name}（${selected.code}）。${last ? `已加载 ${data?.source} 的${interval === "day" ? "不复权历史日线" : "分钟行情"}，最新数据时间 ${last.time}，收盘/最新价 ${last.close} ${data?.currency}。` : "当前没有可用行情，请先核实数据。"}\n结合近期公告与新闻分析，区分已知事实和推断，不要把历史报价称为实时价格。\n${news
          .slice(0, 4)
          .map(
            (e) =>
              `${e.title}\n${e.sources
                .slice(0, 3)
                .map((s) => s.url)
                .join("\n")}`,
          )
          .join("\n")}${reportResearchContext(reports)}`,
      );
    } catch (error) {
      if (owner === generation.current)
        setError(
          typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "model_unavailable"
            ? "研究模型尚未就绪，请选择可用模型后重试。"
            : "研究对话未能创建，请重试。",
        );
    } finally {
      if (owner === generation.current) setResearching(false);
    }
  };
  const shown = (watch?.symbols ?? []).filter(
    (s) =>
      (filter === "all" || (filter === "hk") === s.code.endsWith(".HK")) &&
      `${s.name} ${s.code}`.toLowerCase().includes(query.toLowerCase()),
  );
  if (source && renderSource)
    return renderSource(source, active, () => setSource(null));
  if (openReport && brokerReports)
    return active ? <Suspense fallback={<p role="status">正在打开研报…</p>}>
      <MarketReportReader key={openReport.id} report={openReport} binding={brokerReports} readOnly={readOnly} onBack={() => setOpenReport(null)} />
    </Suspense> : null;
  return (
    <section className="market-page" aria-label="看盘">
      <header className="market-toolbar">
        <div>
          <strong>自选行情</strong>
          <span>{watch?.symbols.length ?? 0} 只 · A 股 / 港股</span>
        </div>
        <button
          onClick={() => setRevision((v) => v + 1)}
          disabled={busy || saving}
          aria-label="刷新行情"
        >
          <RefreshCw size={15} className={busy ? "market-spinning" : ""} />
        </button>
      </header>
      {error ? (
        <div className="market-notice" role="status">
          {error}
          <button onClick={() => setError("")} aria-label="关闭提示">
            <X size={14} />
          </button>
        </div>
      ) : null}
      <div className="market-layout">
        <aside className="market-watch">
          <div className="market-watch-head">
            <strong>我的自选</strong>
            <button
              aria-label="添加自选"
              disabled={readOnly || !watch}
              onClick={() => setAdding((v) => !v)}
            >
              <Plus size={16} />
            </button>
          </div>
          <div className="market-filters">
            {[
              ["all", "全部"],
              ["a", "A 股"],
              ["hk", "港股"],
            ].map(([id, label]) => (
              <button
                key={id}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="market-search">
            <Search size={14} />
            <input
              aria-label="筛选自选股"
              placeholder="筛选已有自选"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {adding ? (
            <MarketSearch
              search={actions.marketSearch}
              active={active}
              symbols={watch?.symbols ?? []}
              disabled={
                saving || readOnly || !watch || watch.symbols.length >= 100
              }
              onAdd={add}
            />
          ) : null}
          <div className="market-stock-list">
            {shown.map((s) => {
              const quote = quotes[s.code]?.bars.at(-1),
                old = quotes[s.code]?.bars.at(-2),
                delta =
                  quote && old && old.close > 0
                    ? (quote.close / old.close - 1) * 100
                    : null;
              return (
                <div
                  className={`market-stock-row ${selected?.code === s.code ? "is-selected" : ""}`}
                  key={s.code}
                >
                  <button
                    className="market-stock"
                    aria-pressed={selected?.code === s.code}
                    aria-label={`${s.name} ${s.code}`}
                    onClick={() => setSelected(s)}
                  >
                    <span>
                      <strong>{s.name}</strong>
                      <small>{s.code}</small>
                    </span>
                    <span
                      className={
                        delta === null
                          ? ""
                          : delta >= 0
                            ? "market-rise"
                            : "market-fall"
                      }
                    >
                      <strong>{price(quote?.close)}</strong>
                      <small title={quoteErrors[s.code] || undefined}>
                        {delta === null
                          ? quote ? "—" : quoteErrors[s.code] ? "暂不可用" : quotes[s.code] ? "暂无行情" : "加载中…"
                          : `${delta >= 0 ? "+" : ""}${delta.toFixed(2)}%`}
                      </small>
                    </span>
                  </button>
                  <button
                    className="market-remove"
                    aria-label={`移除${s.name}`}
                    disabled={readOnly || saving}
                    onClick={() =>
                      void save(watch!.symbols.filter((x) => x.code !== s.code))
                    }
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              );
            })}
            {!shown.length ? (
              <p className="market-muted">
                {watch ? "暂无匹配的自选股" : "正在读取自选股…"}
              </p>
            ) : null}
          </div>
          <div className="market-watch-foot">报价为最近加载的日线收盘价</div>
        </aside>
        <main className="market-center">
          {selected ? (
            <>
              <header className="market-quote">
                <div>
                  <h2>{selected.name}</h2>
                  <span>
                    {selected.code} ·{" "}
                    {selected.code.endsWith(".HK")
                      ? "港股 · 港元"
                      : "A 股 · 人民币"}
                  </span>
                </div>
                <div>
                  <strong
                    className={
                      change === null
                        ? ""
                        : change >= 0
                          ? "market-rise"
                          : "market-fall"
                    }
                  >
                    {price(last?.close)}
                  </strong>
                  {change !== null ? (
                    <span
                      className={change >= 0 ? "market-rise" : "market-fall"}
                    >
                      {change >= 0 ? "+" : ""}
                      {change.toFixed(2)}%
                    </span>
                  ) : null}
                </div>
              </header>
              <div className="market-stats">
                {[
                  [
                    interval === "minute" ? "本分钟开盘" : "开盘",
                    price(last?.open),
                  ],
                  [
                    interval === "minute" ? "本分钟最高" : "最高",
                    price(last?.high),
                  ],
                  [
                    interval === "minute" ? "本分钟最低" : "最低",
                    price(last?.low),
                  ],
                  [
                    interval === "minute" ? "本分钟量" : "成交量",
                    `${compact(last?.volume)} 股`,
                  ],
                  [
                    interval === "minute" ? "本分钟额" : "成交额",
                    compact(last?.amount),
                  ],
                  ["行情时间", last?.time ?? "—"],
                ].map(([label, value]) => (
                  <div key={label}>
                    <span>{label}</span>
                    <b>{value}</b>
                  </div>
                ))}
              </div>
              <div className="market-research-panel">
                <div>
                  <strong>AI 行情研究</strong>
                  <p className="market-research-note">
                    点击后才调用 AI，行情刷新不消耗模型额度。
                  </p>
                </div>
                <button
                  className="market-research"
                  disabled={readOnly || researching}
                  onClick={() => void research()}
                >
                  <Sparkles size={16} />
                  {researching ? "正在创建对话…" : "结合行情继续研究"}
                </button>
              </div>
              <div className="market-chart-controls">
                <div>
                  {(
                    ["minute", "five-day", "day", "week", "month"] as const
                  ).map((p, i) => (
                    <button
                      key={p}
                      aria-pressed={period === p}
                      onClick={() => setPeriod(p)}
                    >
                      {["分时", "五日", "日 K", "周 K", "月 K"][i]}
                    </button>
                  ))}
                </div>
                <span>
                  {interval === "day"
                    ? "不复权 · 历史行情"
                    : period === "five-day"
                      ? "最近五个交易日 · 分钟数据"
                      : "最近交易日 · 分钟数据"}
                  {busy ? " · 加载中" : ""}
                </span>
              </div>
              {data ? (
                <MarketChart
                  bars={data.bars}
                  period={period}
                  currency={data.currency}
                />
              ) : (
                <div className="market-chart-empty">
                  {busy
                    ? "正在加载行情…"
                    : "暂无可用行情，可刷新重试或切换周期。"}
                </div>
              )}
              <div className="market-data-note">
                {data
                  ? `${data.source} · 获取于 ${new Date(data.fetchedAt).toLocaleTimeString("zh-CN")}`
                  : "行情数据加载后显示来源与时间"}
                <span>周 / 月 K 由日线合成</span>
              </div>
            </>
          ) : (
            <div className="market-empty">
              <h2>从你关注的公司开始</h2>
              <p>添加自选股，查看走势和关联事件。</p>
              <div>
                {suggestions.map((s) => (
                  <button
                    key={s.code}
                    disabled={!watch || saving || readOnly}
                    onClick={() => add(s)}
                  >
                    <Plus size={14} />
                    {s.name}
                    <small>{s.code}</small>
                  </button>
                ))}
              </div>
              <button
                className="market-add-link"
                disabled={!watch || readOnly}
                onClick={() => setAdding(true)}
              >
                添加其他股票 →
              </button>
            </div>
          )}
        </main>
        <aside className="market-related">
          <header>
            <div className="market-related-tabs" role="group" aria-label="关联内容">
              <button aria-pressed={relatedTab === "news"} onClick={() => setRelatedTab("news")}>关联资讯</button>
              <button aria-pressed={relatedTab === "reports"} onClick={() => setRelatedTab("reports")}>相关研报{reports.length ? ` ${reports.length}` : ""}</button>
            </div>
            <span>{selected?.name ?? "选择自选股"}</span>
          </header>
          {relatedTab === "reports" ? <>
            {!selected ? <p className="market-muted">选择公司后，查看相关研报。</p>
              : !brokerReports?.actions.findReports ? <p className="market-muted">研报服务暂不可用。</p>
              : !reportLookup.result || reportLookup.result.status === "loading" ? <p className="market-muted" role="status">正在查找相关研报…</p>
              : <>
                {reportLookup.result.status === "error" || reportLookup.result.partial ? <div className="market-muted" role="status">
                  <p>{reportLookup.result.partial ? "部分研报检索未完成，已显示可用结果。" : "相关研报加载失败，请重试。"}</p>
                  <button onClick={reportLookup.retry}>重新加载研报</button>
                </div> : null}
                {reportLookup.result.local ? <p className="market-muted">当前包含本地缓存结果，可能不是最新研报。</p> : null}
                {reportLookup.result.status === "ready" && !reports.length ? <p className="market-muted">暂未找到这家公司的相关研报。</p> : null}
                {reports.map(report => <article key={report.id} className="market-related-report">
                  <h3><button onClick={() => { recordMarketTelemetry("related_report_opened"); setOpenReport(report); }} aria-label={`打开研报：${report.title}`}>{report.title}</button></h3>
                  <p>{[report.institution, report.reportDate, report.reportType].filter(Boolean).join(" · ")}</p>
                  {report.author ? <span>{report.author}</span> : null}
                  {report.industryName ? <span>{report.industryName}</span> : null}
                </article>)}
              </>}
          </> : newsError ? (
            <p className="market-muted">{newsError}</p>
          ) : news.length ? (
            news.map((e) => (
              <article key={e.id}>
                <h3>{e.title}</h3>
                <p>{e.summary}</p>
                <div className="market-source-links">
                  {e.sources.slice(0, 3).map((s) => (
                    <button
                      key={s.id}
                      disabled={!renderSource}
                      onClick={() => setSource(s)}
                    >
                      {s.sourceName} ↗
                    </button>
                  ))}
                </div>
                <span>
                  <Layers size={12} />
                  {e.sources.length} 篇报道
                </span>
              </article>
            ))
          ) : (
            <p className="market-muted">
              {selected
                ? "当前信息源中暂无匹配报道。"
                : "选择公司后，展示相关的聚类事件。"}
            </p>
          )}
        </aside>
      </div>
    </section>
  );
}
