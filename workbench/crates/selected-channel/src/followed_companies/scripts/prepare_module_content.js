(input) => {
  const tableTitles = {
    shareholders: "股东信息",
    key_personnel: "主要人员",
    outward_investments: "对外投资",
    controlled_companies: "控制企业",
    change_records: "变更记录",
    branches: "分支机构",
  };
  const directTitles = {
    overview: ["企业概况", "基本信息"],
    registration: ["工商信息"],
    risk_overview: ["风险概览", "风险扫描"],
    actual_controller: ["实际控制人"],
    peer_analysis: ["同业分析"],
  };
  const module = String(input?.module || "");
  if (module !== "direct" && !Object.hasOwn(tableTitles, module)) {
    throw new Error("Unsupported module preparation");
  }

  const normalize = (value, limit = 200000) => String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
  const normalizedTitle = (value) => normalize(value, 200)
    .replace(/(?:\s*[（(]?\d[\d,]*[）)]?)+\s*$/, "")
    .trim();
  const smallestAncestorWith = (start, predicate) => {
    for (let node = start?.parentElement; node && node !== document.body; node = node.parentElement) {
      if (predicate(node)) return node;
    }
    return null;
  };
  const headingFor = (titles) => Array.from(document.querySelectorAll("h2, h3, h4"))
    .find((heading) => titles.includes(normalizedTitle(heading.textContent))) || null;
  const directScope = (name) => {
    const explicit = document.querySelector(`[data-qcc-module="${name}"]`);
    if (explicit) return explicit;
    const heading = headingFor(directTitles[name]);
    if (heading) {
      if (name === "registration" || name === "actual_controller") {
        return smallestAncestorWith(heading, (node) => Boolean(node.querySelector("table"))) || heading.parentElement;
      }
      return heading.closest("section, [class*='section'], [class*='block'], [class*='module']") || heading.parentElement;
    }
    if (name !== "overview") return null;
    const h1 = document.querySelector("h1");
    return smallestAncestorWith(h1, (node) => normalize(node.textContent).includes("统一社会信用代码"));
  };
  const tableScope = () => {
    const explicit = document.querySelector(`[data-qcc-module="${module}"]`);
    if (explicit) return explicit;
    const heading = headingFor([tableTitles[module]]);
    if (!heading) return null;
    return smallestAncestorWith(heading, (node) => Boolean(node.querySelector("table")))
      || heading.closest("section, [class*='section'], [class*='block'], [class*='module']")
      || heading.parentElement;
  };
  const scopes = (module === "direct"
    ? Object.keys(directTitles).map(directScope)
    : [tableScope()])
    .filter((scope, index, all) => scope && all.indexOf(scope) === index);
  const isVisible = (control) => !control.hidden
    && !control.disabled
    && control.getAttribute("aria-hidden") !== "true"
    && control.getAttribute("aria-disabled") !== "true"
    && !control.closest("[hidden], [aria-hidden='true']")
    && control.style?.display !== "none"
    && control.style?.visibility !== "hidden";
  const controls = scopes
    .flatMap((scope) => Array.from(scope.querySelectorAll("button, a, [role='button']")))
    .filter((control) => isVisible(control)
      && /^(?:更多\s*\d*|展开|展开全文)$/.test(normalize(control.textContent, 80)));

  for (const control of controls) control.click();

  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    let previous = scopes.map((scope) => normalize(scope.textContent)).join("\n");
    let stableSamples = 0;
    const poll = () => {
      const current = scopes.map((scope) => normalize(scope.textContent)).join("\n");
      stableSamples = current === previous ? stableSamples + 1 : 0;
      previous = current;
      if (stableSamples >= 3) return resolve({ module, clicked: controls.length });
      if (Date.now() >= deadline) return reject(new Error("Expanded module content did not stabilize"));
      setTimeout(poll, 100);
    };
    setTimeout(poll, 100);
  });
}
