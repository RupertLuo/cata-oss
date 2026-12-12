() => {
  const normalize = (value, limit) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const field = (text, label, limit = 200) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = text.match(new RegExp(`${escaped}\\s*[：:]\\s*([^|；;]+?)(?=(?:法定代表人|负责人|注册资本|成立日期|所属地区|经营状态|统一社会信用代码)\\s*[：:]|$)`));
    return normalize(match?.[1], limit);
  };
  const anchors = Array.from(document.querySelectorAll("a.title.copy-value[href*='/firm/'], a[href*='/firm/']"));
  const seen = new Set();
  const results = [];
  for (const anchor of anchors) {
    if (results.length >= 10) break;
    let url;
    try {
      url = new URL(anchor.getAttribute("href") || "", location.origin);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || !["qcc.com", "www.qcc.com"].includes(url.hostname) || !/^\/firm\/[A-Za-z0-9_-]+\.html$/.test(url.pathname)) continue;
    url.search = "";
    url.hash = "";
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const card = anchor.closest("div.maininfo, tr.frtrt, article, li") || anchor.parentElement;
    const text = normalize(card?.textContent, 4000);
    const status = normalize(card?.querySelector("[class*='status'], [data-status]")?.textContent, 80)
      || field(text, "经营状态", 80);
    const unifiedSocialCreditCode = text.match(/统一社会信用代码\s*[：:]\s*([0-9ABCDEFGHJKLMNPQRTUWXY]{18})/)?.[1] || null;
    results.push({
      name: normalize(anchor.textContent, 200),
      unifiedSocialCreditCode,
      status,
      legalRepresentative: field(text, "法定代表人") || field(text, "负责人"),
      registeredCapital: field(text, "注册资本"),
      establishedOn: field(text, "成立日期", 80),
      region: field(text, "所属地区", 120),
      qccUrl: normalize(url.href, 500),
    });
  }
  const candidates = results.filter((result) => result.name && result.qccUrl);
  if (candidates.length > 0) return { state: "results", candidates };
  if (anchors.length > 0) throw new Error("Search result structure is invalid");

  const emptyState = document.querySelector(".search-empty, [data-qcc-search-empty='true'], [data-empty-state='search'], [class*='empty']");
  const emptyText = normalize(emptyState?.textContent, 200);
  if (!/暂无搜索结果|未找到.{0,20}企业|没有找到.{0,20}企业/.test(emptyText)) {
    throw new Error("Search result state is unavailable");
  }
  return { state: "empty", candidates: [] };
}
