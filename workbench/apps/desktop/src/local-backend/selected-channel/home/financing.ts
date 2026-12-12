// Financing records retain source identities and units; no inferred valuation or event counts.
export interface FinancingQuery {
  company?: string; companyId?: string; investor?: string; industry?: string;
  province?: string; round?: string; start?: string; end?: string; cursor?: string;
}
export interface FinancingRecord {
  id: string; companyId: string | null; company: string | null; date: string | null;
  description: string | null; round: string | null; amount: string | null; currency: string | null;
  industry: string | null; province: string | null; investors: string | null;
  sourceTitle: string | null; sourceUrl: string | null;
}
export interface FinancingPage {
  items: FinancingRecord[]; nextCursor: string | null; queriedAt: string; source: "Cata Private Markets"; dateBasis: "finDate";
}
const invalid = (): never => { throw new Error("Invalid financing response"); };
function object(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : invalid();
}
export function financingSourceUrl(value: string | null): string | null {
  if (!value) return null;
  try { const url = new URL(value); return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}
export function decodeFinancingPage(value: unknown): FinancingPage {
  const v = object(value);
  // Normalize the previous backend label during the desktop upgrade window.
  if (!Array.isArray(v.items) || v.items.length > 30 || !["Cata Private Markets", "Choice"].includes(v.source as string) || v.dateBasis !== "finDate"
    || typeof v.queriedAt !== "string" || v.queriedAt.length > 64 || !Number.isFinite(Date.parse(v.queriedAt))
    || !(v.nextCursor === null || (typeof v.nextCursor === "string" && v.nextCursor.length > 0 && v.nextCursor.length <= 16_000))) invalid();
  const ids = new Set<string>();
  const items = (v.items as unknown[]).map(value => {
    const row = object(value);
    if (typeof row.id !== "string" || !/^[a-f0-9]{64}$/i.test(row.id) || ids.has(row.id)) invalid();
    ids.add(row.id as string);
    const fields = ["companyId", "company", "date", "description", "round", "amount", "currency", "industry", "province", "investors", "sourceTitle", "sourceUrl"] as const;
    const result = { id: row.id } as FinancingRecord;
    for (const key of fields) {
      const text = row[key];
      if (!(text === null || (typeof text === "string" && text.length <= 30_000))) invalid();
      result[key] = text as string | null;
    }
    result.sourceUrl = financingSourceUrl(result.sourceUrl);
    return result;
  });
  return { items, nextCursor: v.nextCursor as string | null, queriedAt: v.queriedAt as string, source: "Cata Private Markets", dateBasis: "finDate" };
}
