() => {
  const MAX_FIELDS = 100;
  const normalize = (value, limit) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const cleanValue = (value, limit) => normalize(value, limit)
    .replace(/\s*(?:(?:复制|展开全文|展开|收起|更多\s*\d*)\s*)+$/u, "")
    .trim();
  const titles = {
    overview: ["企业概况", "基本信息"],
    registration: ["工商信息"],
    risk_overview: ["风险概览", "风险扫描"],
    actual_controller: ["实际控制人"],
    peer_analysis: ["同业分析"],
  };
  const requiredModules = new Set(["overview", "registration"]);
  const keyByLabel = {
    "公司名称": "companyName", "经营状态": "status", "简介": "introduction",
    "企业名称": "companyName", "曾用名": "formerNames",
    "统一社会信用代码": "unifiedSocialCreditCode", "法定代表人": "legalRepresentative",
    "注册资本": "registeredCapital", "成立日期": "establishedOn", "登记状态": "registrationStatus",
    "电话": "phone", "邮箱": "email", "官网": "website", "地址": "address",
    "企查查行业": "industry", "行业代码": "industryCode",
    "关联企业数": "relatedCompaniesCount", "企业规模": "companySize", "所属地区": "region",
    "参保人数": "insuredEmployees", "分支机构参保人数": "branchInsuredEmployees",
    "注册地址": "registeredAddress", "注册地址邮编": "registeredPostalCode",
    "通信地址": "mailingAddress", "通信地址邮编": "mailingPostalCode",
    "年报年份": "annualReportYear",
    "自身风险": "ownRisk", "关联风险": "relatedRisk",
    "历史信息": "historicalInformation", "提示信息": "warningInformation",
    "姓名": "name", "持股比例": "controlRatio", "行业": "industry",
    "全国排名": "nationalRanking", "本省排名": "provincialRanking",
  };
  const normalizedTitle = (value) => normalize(value, 200).replace(/\s*[（(]?\d[\d,]*[）)]?\s*$/, "").trim();
  const smallestAncestorWith = (start, predicate) => {
    for (let node = start?.parentElement; node && node !== document.body; node = node.parentElement) {
      if (predicate(node)) return node;
    }
    return null;
  };
  const findHeading = (module) => Array.from(document.querySelectorAll("h2, h3, h4"))
    .find((heading) => titles[module].includes(normalizedTitle(heading.textContent)));
  const findSection = (module) => {
    const explicit = document.querySelector(`[data-qcc-module="${module}"]`);
    if (explicit) return explicit;
    const heading = findHeading(module);
    if (!heading) return null;
    if (module === "registration" || module === "actual_controller") {
      return smallestAncestorWith(heading, (node) => Boolean(node.querySelector("table"))) || heading.parentElement;
    }
    return heading.closest("section, [class*='section'], [class*='block'], [class*='module']") || heading.parentElement;
  };
  const add = (values, label, value, fallbackKey) => {
    label = normalize(label, 80);
    const key = keyByLabel[label] || fallbackKey || `field${values.length}`;
    value = cleanValue(value, key === "introduction" ? 20000 : 2000);
    if (!label || !value) return;
    if (values.length >= MAX_FIELDS) throw new Error("Direct module field limit exceeded");
    values.push({ key, label, value });
  };
  const addUnique = (values, label, value, fallbackKey) => {
    const key = keyByLabel[normalize(label, 80)] || fallbackKey;
    if (key && values.some((field) => field.key === key)) return;
    add(values, label, value, fallbackKey);
  };
  const shortestElementStartingWith = (scope, label) => Array.from(scope.querySelectorAll("div, p, li"))
    .filter((element) => normalize(element.textContent, 2000).startsWith(label))
    .sort((left, right) => normalize(left.textContent, 2000).length
      - normalize(right.textContent, 2000).length)[0] || null;
  const copyValue = (scope) => cleanValue(scope?.querySelector(".copy-value")?.textContent, 2000);
  const annualReportYear = (scope) => normalize(scope?.textContent, 2000)
    .match(/[（(](\d{4})年报[）)]/)?.[1] || "";
  const summaryValue = (scope, label) => {
    const matches = Array.from(scope.querySelectorAll("div, p, li"))
      .map((element) => normalize(element.textContent, 2000))
      .filter((text) => text.startsWith(label))
      .map((text) => text.slice(label.length).replace(/^[：:]\s*/, "").trim())
      .filter(Boolean)
      .sort((left, right) => left.length - right.length);
    return matches[0] || "";
  };
  const extractOverview = () => {
    const explicit = document.querySelector('[data-qcc-module="overview"]');
    if (explicit) return extractSection("overview", explicit);
    const h1 = document.querySelector("h1");
    const hasBasicInfo = Array.from(document.querySelectorAll("a, [role='tab']"))
      .some((element) => /^基本信息(?:\s|\d|$)/.test(normalize(element.textContent, 100)));
    const summary = smallestAncestorWith(h1, (node) => normalize(node.textContent, 20000).includes("统一社会信用代码"));
    if (!h1 || !hasBasicInfo || !summary) throw new Error("Required direct module extraction failed: overview");
    const values = [];
    add(values, "公司名称", h1.textContent, "companyName");
    const status = Array.from((h1.parentElement || h1).querySelectorAll("span, a, div"))
      .map((element) => normalize(element.textContent, 20))
      .find((text) => /^(?:存续|在业|开业|在营|吊销|注销|迁出|停业|清算)$/.test(text));
    add(values, "经营状态", status, "status");
    for (const [label, key] of [
      ["统一社会信用代码", "unifiedSocialCreditCode"], ["注册资本", "registeredCapital"],
      ["成立日期", "establishedOn"], ["电话", "phone"], ["邮箱", "email"],
      ["企业规模", "companySize"], ["简介", "introduction"],
    ]) add(values, label, summaryValue(summary, label), key);
    const legalRepresentative = shortestElementStartingWith(summary, "法定代表人");
    add(
      values,
      "法定代表人",
      legalRepresentative?.querySelector(".partner a, a")?.textContent,
      "legalRepresentative",
    );
    add(
      values,
      "关联企业数",
      legalRepresentative?.querySelector(".count")?.textContent,
      "relatedCompaniesCount",
    );
    const website = shortestElementStartingWith(summary, "官网");
    add(values, "官网", copyValue(website), "website");
    const address = shortestElementStartingWith(summary, "地址");
    add(values, "地址", copyValue(address), "address");
    const industryCell = Array.from(summary.querySelectorAll(".industry-cell"))
      .find((cell) => normalize(cell.querySelector(".ntag")?.textContent, 80) === "企查查行业");
    const industryParts = Array.from(industryCell?.querySelectorAll(".industry-text .inline-block") || [])
      .map((part) => normalize(part.textContent, 200))
      .filter(Boolean);
    const industryCode = industryParts.at(-1)?.match(/[（(]([^（）()]+)[）)]\s*$/)?.[1] || "";
    const industryPath = industryParts
      .map((part) => part.replace(/[（(][^（）()]+[）)]\s*$/, "").trim())
      .filter(Boolean)
      .join(" / ");
    add(values, "企查查行业", industryPath, "industry");
    add(values, "行业代码", industryCode, "industryCode");
    if (!values.some((field) => field.key === "unifiedSocialCreditCode")) {
      throw new Error("Required direct module extraction failed: overview");
    }
    return { moduleTitle: "基本信息", state: "ready", fields: values };
  };
  const extractRiskSummary = () => {
    const explicit = findSection("risk_overview");
    if (explicit) return extractSection("risk_overview", explicit);
    const values = [];
    for (const [label, key] of [
      ["自身风险", "ownRisk"], ["关联风险", "relatedRisk"],
      ["历史信息", "historicalInformation"], ["提示信息", "warningInformation"],
    ]) {
      const match = Array.from(document.querySelectorAll("a, span, div"))
        .map((element) => normalize(element.textContent, 100))
        .find((text) => new RegExp(`^${label}\\s+\\d[\\d,]*$`).test(text));
      if (match) add(values, label, match.match(/(\d[\d,]*)$/)?.[1], key);
    }
    return values.length > 0
      ? { moduleTitle: "风险概览", state: "ready", fields: values }
      : { moduleTitle: null, state: "failed", fields: [] };
  };
  const extractSection = (module, section = findSection(module)) => {
    const required = requiredModules.has(module);
    const failed = (moduleTitle = null) => {
      if (required) throw new Error(`Required direct module extraction failed: ${module}`);
      return { moduleTitle, state: "failed", fields: [] };
    };
    if (!section) return failed();
    const heading = section.querySelector("h2, h3, h4");
    const moduleTitle = normalizedTitle(heading?.textContent);
    if (!moduleTitle || !titles[module].includes(moduleTitle)) return failed();
    const sectionText = normalize(section.textContent, 200000);
    const permissionUnavailable = /暂无权限|权限后查看|开通.{0,20}(?:VIP|SVIP)|(?:VIP|SVIP).{0,20}查看/.test(sectionText);
    if (permissionUnavailable) {
      if (required) throw new Error(`Required direct module is unavailable: ${module}`);
      return { moduleTitle, state: "unavailable", fields: [] };
    }
    const values = [];
    for (const element of section.querySelectorAll("[data-label][data-value]")) {
      add(values, element.getAttribute("data-label"), element.getAttribute("data-value"));
    }
    for (const row of section.querySelectorAll("table tr")) {
      const cells = Array.from(row.querySelectorAll("th, td"));
      if (cells.length > 0 && cells.every((cell) => cell.tagName === "TH")) continue;
      if (module === "actual_controller" && cells.length >= 2 && cells.every((cell) => cell.tagName === "TD")) {
        const table = row.closest("table");
        const tableRows = Array.from(table?.children || []).flatMap((child) => {
          if (child.tagName === "TR") return [child];
          if (["THEAD", "TBODY", "TFOOT"].includes(child.tagName)) {
            return Array.from(child.children).filter((candidate) => candidate.tagName === "TR");
          }
          return [];
        });
        const headerRow = tableRows
          .find((candidate) => Array.from(candidate.children).some((cell) => cell.tagName === "TH"));
        const headers = Array.from(headerRow?.children || [])
          .map((cell) => normalize(cell.textContent, 80));
        const rowIndex = tableRows
          .filter((candidate) => Array.from(candidate.children).some((cell) => cell.tagName === "TD"))
          .indexOf(row);
        const nameCell = cells[headers.indexOf("实际控制人")];
        const fieldDefinitions = [
          ["name", "实际控制人", nameCell?.querySelector(".name a, .name")?.textContent],
          ["relatedCompaniesCount", "关联企业数", nameCell?.querySelector(".app-war-link-count")?.textContent],
          ["directShareholdingRatio", "直接持股比例", cells[headers.indexOf("直接持股比例")]?.textContent],
          ["totalShareholdingRatio", "总持股比例", cells[headers.indexOf("总持股比例")]?.textContent],
          ["votingRightsRatio", "表决权比例", cells[headers.indexOf("表决权比例")]?.textContent],
        ];
        for (const [key, label, value] of fieldDefinitions) {
          const cleaned = cleanValue(value, 2000);
          if (!cleaned) continue;
          if (values.length >= MAX_FIELDS) throw new Error("Direct module field limit exceeded");
          values.push({ key: `controller.${rowIndex}.${key}`, label, value: cleaned });
        }
        continue;
      }
      for (let index = 0; index + 1 < cells.length; index += 2) {
        const label = normalize(cells[index].textContent, 80);
        const valueCell = cells[index + 1];
        if (module !== "registration") {
          add(values, label, valueCell.textContent);
          continue;
        }
        if (label === "企业名称") {
          const companyName = Array.from(valueCell.querySelectorAll(".copy-value"))
            .find((element) => !element.closest(".original-name-list"));
          add(values, label, companyName?.textContent || valueCell.textContent, "companyName");
          const formerNames = Array.from(valueCell.querySelectorAll(".original-name-list > div"))
            .map((entry) => cleanValue(entry.textContent, 500).replace(/\s*复制\s*/g, ""))
            .filter(Boolean)
            .join("；");
          add(values, "曾用名", formerNames, "formerNames");
          continue;
        }
        if (label === "法定代表人") {
          add(values, label, valueCell.querySelector("a")?.textContent, "legalRepresentative");
          add(values, "关联企业数", valueCell.querySelector(".count")?.textContent, "relatedCompaniesCount");
          continue;
        }
        if (label === "注册地址" || label === "通信地址") {
          const addressValue = Array.from(valueCell.querySelectorAll(".copy-value"))
            .find((element) => !element.classList.contains("postal-code"));
          add(values, label, addressValue?.textContent, keyByLabel[label]);
          add(
            values,
            `${label}邮编`,
            valueCell.querySelector(".postal-code")?.textContent,
            keyByLabel[`${label}邮编`],
          );
          addUnique(values, "年报年份", annualReportYear(valueCell), "annualReportYear");
          continue;
        }
        if (label === "参保人数" || label === "分支机构参保人数") {
          add(values, label, valueCell.querySelector("span")?.textContent || valueCell.textContent, keyByLabel[label]);
          addUnique(values, "年报年份", annualReportYear(valueCell), "annualReportYear");
          continue;
        }
        add(values, label, valueCell.textContent);
      }
    }
    for (const term of section.querySelectorAll("dt")) add(values, term.textContent, term.nextElementSibling?.textContent);
    if (module === "peer_analysis" && values.length === 0) {
      const industry = sectionText.match(/该企业属于\s*([^，,；;]{1,80}?)\s*[，,]\s*全国同行企业/)?.[1];
      const national = sectionText.match(/超过全国\s*(\d+(?:\.\d+)?)%\s*的同行企业/)?.[1];
      const provincial = sectionText.match(/超过本省\s*(\d+(?:\.\d+)?)%\s*的同行企业/)?.[1];
      add(values, "行业", industry, "industry");
      add(values, "全国排名", national ? `超过全国${national}%的同行企业` : "", "nationalRanking");
      add(values, "本省排名", provincial ? `超过本省${provincial}%的同行企业` : "", "provincialRanking");
    }
    if (values.length > 0) return { moduleTitle, state: "ready", fields: values };
    const emptyText = normalize(section.querySelector(".qcc-empty, [data-qcc-empty='true'], [data-empty-state='module'], [class*='empty']")?.textContent, 200);
    if (!required && /暂无.{0,20}(?:数据|信息|内容|风险|控制人|同业)/.test(emptyText)) {
      return { moduleTitle, state: "empty", fields: [] };
    }
    return failed(moduleTitle);
  };
  return {
    overview: extractOverview(),
    registration: extractSection("registration"),
    riskOverview: extractRiskSummary(),
    actualController: extractSection("actual_controller"),
    peerAnalysis: extractSection("peer_analysis"),
  };
}
