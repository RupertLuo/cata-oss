import { useEffect, useRef, useState } from "react";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { MarketSymbol } from "../../local-backend/selected-channel/home/market";

export function MarketSearch({
  search,
  active,
  symbols,
  disabled,
  onAdd,
}: {
  search?: (query: string, signal?: AbortSignal) => Promise<MarketSymbol[]>;
  active: boolean;
  symbols: MarketSymbol[];
  disabled: boolean;
  onAdd(symbol: MarketSymbol): void;
}) {
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [result, setResult] = useState<{
    query: string;
    items: MarketSymbol[];
    failed?: string;
  } | null>(null);
  const cache = useRef(
    new Map<string, { at: number; items: MarketSymbol[] }>(),
  );
  const term = query.trim();
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  useEffect(() => {
    if (!term || composing || !active || !visible || !search || disabled)
      return;
    const cached = cache.current.get(term);
    if (cached && Date.now() - cached.at < 300000) {
      setResult({ query: term, items: cached.items });
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void search(term, abort.signal)
        .then((items) => {
          if (abort.signal.aborted) return;
          if (cache.current.size >= 16)
            cache.current.delete(cache.current.keys().next().value!);
          cache.current.set(term, { at: Date.now(), items });
          setResult({ query: term, items });
        })
        .catch((error: unknown) => {
          if (!abort.signal.aborted)
            setResult({
              query: term,
              items: [],
              failed: error instanceof LocalApiError && error.status === 404
                ? "当前服务版本不支持股票搜索，请更新并重启应用。"
                : "搜索暂不可用，请稍后重新输入。",
            });
        });
    }, 350);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [term, composing, active, visible, search, disabled]);
  const current = result?.query === term ? result : null;
  return (
    <div className="market-add">
      <input
        type="search"
        autoFocus
        aria-label="搜索股票"
        placeholder="名称、拼音首字母或代码"
        maxLength={40}
        value={query}
        disabled={disabled}
        onChange={(e) => setQuery(e.target.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
      />
      <p className="market-muted" role="status">
        {!search
          ? "股票搜索暂不可用，请更新应用后重试。"
          : disabled && symbols.length >= 100
            ? "自选已达 100 只，请先移除后再添加。"
            : !term
              ? "输入股票名称或代码，选择结果即可加入自选。"
              : composing
                ? ""
                : !current
                  ? "正在搜索…"
                  : current.failed
                    ? current.failed
                    : !current.items.length
                      ? "未找到匹配股票，试试其他名称或代码。"
                      : `找到 ${current.items.length} 只股票`}
      </p>
      {current && !current.failed && (
        <ul className="market-search-results" aria-label="股票搜索结果">
          {current.items.map((symbol) => {
            const added = symbols.some((s) => s.code === symbol.code);
            return (
              <li key={symbol.code}>
                <button
                  type="button"
                  disabled={disabled || added}
                  aria-label={`${added ? "已添加" : "添加"}${symbol.name} ${symbol.code}`}
                  onClick={() => onAdd(symbol)}
                >
                  <span>
                    <strong>{symbol.name}</strong>
                    <small>
                      {symbol.code} ·{" "}
                      {symbol.code.endsWith(".HK") ? "港股" : "A 股"}
                    </small>
                  </span>
                  <span>{added ? "已添加" : "添加"}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
