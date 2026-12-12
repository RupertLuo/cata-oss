(input) => {
  const modules = {
    shareholders: "股东信息",
    key_personnel: "主要人员",
    outward_investments: "对外投资",
    controlled_companies: "控制企业",
    change_records: "变更记录",
    branches: "分支机构",
  };
  const module = String(input?.module || "");
  const moduleTitle = modules[module];
  if (!moduleTitle) throw new Error("Unsupported table module");
  const normalize = (value, limit) => String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const cleanValue = (value, limit) => normalize(value, limit)
    .replace(/\s*(?:(?:复制|展开全文|展开|收起|更多\s*\d*)\s*)+$/u, "")
    .trim();
  const nameValue = (cell) => cleanValue(
    cell.querySelector(".name a, .name")?.textContent || cell.textContent,
    200,
  );
  const relatedCompaniesCount = (cell) => cleanValue(
    cell.querySelector(".app-war-link-count")?.textContent,
    40,
  );
  const tagValues = (cell) => Array.from(cell.querySelectorAll(".app-tdcoy-tags .ntag"))
    .map((tag) => cleanValue(tag.textContent, 80))
    .filter(Boolean);
  const identityLabels = new Set(["法定代表人", "大股东", "实际控制人", "受益所有人"]);
  const parseTotal = (value) => {
    value = String(value || "").trim();
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) return null;
    const total = Number(value.replace(/,/g, ""));
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  };
  const parseTitle = (value) => normalize(value, 200).replace(/(?:\s*[（(]?\d[\d,]*[）)]?)+\s*$/, "").trim();
  const parseCount = (value, title) => {
    const text = normalize(value, 200);
    if (!text.startsWith(title)) return null;
    const suffix = text.slice(title.length);
    const matches = suffix.match(/\d[\d,]*/g) || [];
    const residue = suffix.replace(/\d[\d,]*/g, "").replace(/[（）()\s]/g, "");
    if (matches.length === 0 || residue) return null;
    const totals = matches.map(parseTotal);
    return totals.every((total) => total !== null && total === totals[0]) ? totals[0] : null;
  };
  const smallestAncestorWith = (start, predicate) => {
    for (let node = start?.parentElement; node && node !== document.body; node = node.parentElement) {
      if (predicate(node)) return node;
    }
    return null;
  };
  let section = document.querySelector(`[data-qcc-module="${module}"]`);
  let heading = section?.querySelector("h2, h3, h4") || null;
  if (!section) {
    heading = Array.from(document.querySelectorAll("h2, h3, h4"))
      .find((candidate) => parseTitle(candidate.textContent) === moduleTitle) || null;
    if (heading) {
      section = smallestAncestorWith(heading, (node) => Boolean(node.querySelector("table")))
        || heading.closest("section, [class*='section'], [class*='block'], [class*='module']")
        || heading.parentElement;
    }
  }
  if (!section) {
    const zeroCountControl = Array.from(document.querySelectorAll(".sub-nav .item, [role='tab']"))
      .find((control) => parseTitle(control.textContent) === moduleTitle && parseCount(control.textContent, moduleTitle) === 0);
    if (zeroCountControl) {
      return {
        state: "ready",
        module,
        moduleTitle,
        headers: [],
        rows: [],
        publicTotal: 0,
        pageMarker: "1/1",
        hasNext: false,
        nextDisabled: true,
      };
    }
    throw new Error("Table module is unavailable");
  }
  heading ||= section.querySelector("h2, h3, h4");
  const headingText = normalize(heading?.textContent, 200);
  if (!headingText) throw new Error("Table module title is unavailable");
  const observedTitle = parseTitle(headingText);
  if (!observedTitle || observedTitle.length > 80) throw new Error("Table module title is invalid");
  const sectionText = normalize(section.textContent, 200000);
  const permissionUnavailable = /暂无权限|权限后查看|开通.{0,20}(?:VIP|SVIP)|(?:VIP|SVIP).{0,20}查看/.test(sectionText);
  if (permissionUnavailable && observedTitle === moduleTitle) {
    return { state: "unavailable", module, moduleTitle: observedTitle };
  }
  const table = section.querySelector("table");
  if (!table) throw new Error("Table is unavailable");
  const topRows = Array.from(table.children).flatMap((child) => {
    if (child.tagName === "TR") return [child];
    if (["THEAD", "TBODY", "TFOOT"].includes(child.tagName)) {
      return Array.from(child.children).filter((row) => row.tagName === "TR");
    }
    return [];
  });
  const headerRow = topRows.find((row) => Array.from(row.children).some((cell) => cell.tagName === "TH")) || topRows[0];
  if (!headerRow) throw new Error("Table header is unavailable");
  const headerCells = Array.from(headerRow.children).filter((cell) => ["TH", "TD"].includes(cell.tagName));
  if (headerCells.length > 50) throw new Error("Table column limit exceeded");
  const sourceHeaders = headerCells.map((cell) => normalize(cell.textContent, 80));
  const extraHeaders = module === "shareholders"
    ? ["股东标签", "关联企业数"]
    : module === "key_personnel"
      ? ["身份标签", "关联企业数", "国籍/地区"]
      : [];
  const headers = sourceHeaders.flatMap((header, index) => {
    if (module === "key_personnel" && header === "个人简介") return [];
    return index === 1 ? [header, ...extraHeaders] : [header];
  });
  const allRows = topRows.filter((row) => row !== headerRow);
  if (allRows.length > 200) throw new Error("Table row limit exceeded");
  const rows = allRows.map((row) => {
    const directCells = Array.from(row.children).filter((cell) => cell.tagName === "TD");
    let cells = directCells;
    if (module === "change_records" && directCells.length === sourceHeaders.length - 1) {
      const nestedTable = directCells.at(-1)?.querySelector("table");
      const nestedRows = nestedTable ? Array.from(nestedTable.children).flatMap((child) => {
        if (child.tagName === "TR") return [child];
        if (["THEAD", "TBODY", "TFOOT"].includes(child.tagName)) {
          return Array.from(child.children).filter((nestedRow) => nestedRow.tagName === "TR");
        }
        return [];
      }) : [];
      const nestedCells = Array.from(nestedRows[0]?.children || []).filter((cell) => cell.tagName === "TD");
      if (nestedCells.length === 2) cells = [...directCells.slice(0, -1), ...nestedCells];
    }
    if (cells.length > 50) throw new Error("Table column limit exceeded");
    return cells.flatMap((cell, index) => {
      const header = sourceHeaders[index];
      if (module === "key_personnel" && header === "个人简介") return [];
      const value = index === 1
        && ["shareholders", "key_personnel", "outward_investments", "controlled_companies"].includes(module)
        ? nameValue(cell)
        : header === "职务/本届任期" && cell.children.length > 1
          ? Array.from(cell.children)
            .map((child) => cleanValue(child.textContent, 200))
            .filter(Boolean)
            .join(" ")
        : cleanValue(cell.textContent, 200);
      if (index !== 1 || extraHeaders.length === 0) return [value];
      const tags = tagValues(cell);
      if (module === "shareholders") {
        return [value, tags.join("、"), relatedCompaniesCount(cell)];
      }
      return [
        value,
        tags.filter((tag) => identityLabels.has(tag)).join("、"),
        relatedCompaniesCount(cell),
        tags.filter((tag) => !identityLabels.has(tag)).join("、"),
      ];
    });
  }).filter((row) => row.length > 0 && row.some(Boolean));

  const explicitAttribute = section.getAttribute("data-public-total");
  const explicitTotal = explicitAttribute === null ? null : parseTotal(explicitAttribute);
  if (explicitAttribute !== null && explicitTotal === null) throw new Error("Public total is invalid");
  const titleTotal = parseCount(headingText, observedTitle);
  const controlTotal = Array.from(section.querySelectorAll("a, button, [role='tab']"))
    .map((control) => parseCount(control.textContent, observedTitle))
    .find((total) => total !== null) ?? null;
  const totals = [titleTotal, controlTotal, explicitTotal].filter((total) => total !== null);
  if (new Set(totals).size > 1) throw new Error("Public total evidence conflicts");
  const publicTotal = titleTotal ?? controlTotal ?? explicitTotal;
  if (publicTotal === null) throw new Error("Public total is unavailable");

  const allControls = Array.from(section.querySelectorAll("a, button, [role='button']"));
  const explicitNext = section.querySelector("[data-qcc-page-next], button[aria-label='下一页'], a[aria-label='下一页'], .pagination-next, .next");
  const activePage = section.querySelector("[aria-current='page'], .pagination .active, .qcc-pagination .active, [class*='pagination'] .active");
  const pagination = activePage?.closest(".pagination, .qcc-pagination, [class*='pagination']")
    || explicitNext?.closest(".pagination, .qcc-pagination, [class*='pagination']")
    || null;
  const paginationControls = pagination ? Array.from(pagination.querySelectorAll("a, button, [role='button']")) : allControls;
  const next = explicitNext || paginationControls.find((control) => /^(?:>|下一页)$/.test(normalize(control.textContent, 40))) || null;
  const explicitMarker = normalize(section.getAttribute("data-page-marker"), 40);
  let currentPage = 1;
  let totalPages = 1;
  if (activePage || pagination) {
    currentPage = Number(normalize(activePage?.textContent, 40)) || 1;
    const pageNumbers = paginationControls.flatMap((control) => {
      const match = normalize(control.textContent, 40).match(/^(?:\.\.\.)?(\d+)$/);
      return match ? [Number(match[1])] : [];
    });
    if (pageNumbers.length > 0) totalPages = Math.max(...pageNumbers);
  } else if (explicitMarker) {
    const marker = explicitMarker.match(/^(\d+)\/(\d+)$/);
    if (!marker) throw new Error("Page marker is unavailable");
    currentPage = Number(marker[1]);
    totalPages = Number(marker[2]);
  }
  if (!Number.isSafeInteger(currentPage) || !Number.isSafeInteger(totalPages) || currentPage < 1 || totalPages < 1 || currentPage > totalPages) {
    throw new Error("Page marker is invalid");
  }
  const pageMarker = `${currentPage}/${totalPages}`;
  const nextDisabled = !next || next.hasAttribute("disabled") || next.getAttribute("aria-disabled") === "true" || /disabled/.test(next.className || "");
  return {
    state: "ready",
    module,
    moduleTitle: observedTitle,
    headers,
    rows,
    publicTotal,
    pageMarker,
    hasNext: Boolean(next),
    nextDisabled,
  };
}
