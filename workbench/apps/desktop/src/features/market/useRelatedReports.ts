import { useEffect, useRef, useState } from "react";
import type { BrokerReportResource } from "../../local-backend/research-repository/broker-reports/contracts";
import type { MarketSymbol } from "../../local-backend/selected-channel/home/market";
import type { BrokerReportsActions } from "../research-repository/broker-reports/binding";
import { companyNames, relatedReports } from "./related-reports";

interface ReportLookup {
  code: string;
  reports: BrokerReportResource[];
  status: "loading" | "ready" | "error";
  local: boolean;
  partial: boolean;
}

export function useRelatedReports(
  selected: MarketSymbol | null,
  active: boolean,
  findReports: BrokerReportsActions["findReports"],
) {
  const [result, setResult] = useState<ReportLookup | null>(null);
  const [revision, setRevision] = useState(0);
  const cache = useRef(
    new Map<string, { time: number; value: ReportLookup }>(),
  );
  useEffect(() => {
    if (!selected || !active || !findReports) return;
    const cached = cache.current.get(selected.code);
    if (cached && Date.now() - cached.time < 300_000) {
      setResult(cached.value);
      return;
    }
    const abort = new AbortController();
    setResult({
      code: selected.code,
      reports: [],
      status: "loading",
      local: false,
      partial: false,
    });
    // Two bounded metadata searches, independent of quote polling and chart periods.
    const queries = [
      selected.code.split(".")[0],
      companyNames(selected).at(-1) ?? selected.name,
    ];
    void Promise.allSettled(
      queries.map((query) =>
        Promise.resolve().then(() => findReports(query, abort.signal)),
      ),
    ).then((outcomes) => {
      if (abort.signal.aborted) return;
      const pages = outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" ? [outcome.value] : [],
      );
      const value: ReportLookup = {
        code: selected.code,
        reports: relatedReports(
          pages.flatMap((page) => page.data),
          selected,
        ),
        status: pages.length ? "ready" : "error",
        partial: pages.length > 0 && pages.length < queries.length,
        local: pages.some((page) => page.source === "localHistory"),
      };
      setResult(value);
      if (value.status === "ready" && !value.partial) {
        cache.current.set(selected.code, { time: Date.now(), value });
        if (cache.current.size > 12)
          cache.current.delete(cache.current.keys().next().value!);
      }
    });
    return () => abort.abort();
  }, [selected, active, findReports, revision]);
  return {
    result: result?.code === selected?.code ? result : null,
    retry: () => {
      if (selected) cache.current.delete(selected.code);
      setRevision((value) => value + 1);
    },
  };
}
