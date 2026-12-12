() => {
  const normalize = (value, limit) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const body = normalize(document.body?.textContent, 200000);
  const creditCode = body.match(/统一社会信用代码\s*[：:]?\s*([0-9A-Z]{10,30})/i)?.[1] || "";
  const keyNo = location.pathname.match(/^\/firm\/([A-Za-z0-9_-]{1,128})\.html$/)?.[1] || "";
  const moduleTitles = Array.from(document.querySelectorAll("h2, h3, h4, [data-qcc-module]"))
    .map((element) => normalize(element.getAttribute("data-qcc-module") || element.textContent, 80))
    .filter(Boolean)
    .slice(0, 40);
  return {
    origin: normalize(location.origin, 200),
    companyName: normalize(document.querySelector("h1, .company-name, [class*='firm-name']")?.textContent, 200),
    unifiedSocialCreditCode: normalize(creditCode, 30),
    qccKeyNo: normalize(keyNo, 128),
    moduleTitles,
  };
}
