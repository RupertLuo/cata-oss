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
  const parseTitle = (value) => normalize(value, 200).replace(/(?:\s*[（(]?\d[\d,]*[）)]?)+\s*$/, "").trim();
  const smallestAncestorWith = (start, predicate) => {
    for (let node = start?.parentElement; node && node !== document.body; node = node.parentElement) {
      if (predicate(node)) return node;
    }
    return null;
  };
  let section = document.querySelector(`[data-qcc-module="${module}"]`);
  if (!section) {
    const heading = Array.from(document.querySelectorAll("h2, h3, h4"))
      .find((candidate) => parseTitle(candidate.textContent) === moduleTitle);
    if (heading) section = smallestAncestorWith(heading, (node) => Boolean(node.querySelector("table")));
  }
  if (!section) throw new Error("Table module is unavailable");

  const readPageState = () => {
    const activePage = section.querySelector("[aria-current='page'], .pagination .active, .qcc-pagination .active, [class*='pagination'] .active");
    const explicitNext = section.querySelector("[data-qcc-page-next], button[aria-label='下一页'], a[aria-label='下一页'], .pagination-next, .next");
    const pagination = activePage?.closest(".pagination, .qcc-pagination, [class*='pagination']")
      || explicitNext?.closest(".pagination, .qcc-pagination, [class*='pagination']")
      || null;
    if (pagination && !activePage) return null;
    if (activePage) {
      const paginationControls = Array.from(pagination.querySelectorAll("a, button, [role='button']"));
      const currentPage = Number(normalize(activePage.textContent, 40));
      const pageNumbers = paginationControls.flatMap((control) => {
        const match = normalize(control.textContent, 40).match(/^(?:\.\.\.)?(\d+)$/);
        return match ? [Number(match[1])] : [];
      });
      const totalPages = pageNumbers.length > 0 ? Math.max(...pageNumbers) : currentPage;
      return { currentPage, totalPages };
    }
    const explicitMarker = normalize(section.getAttribute("data-page-marker"), 40);
    if (!explicitMarker) return { currentPage: 1, totalPages: 1 };
    const marker = explicitMarker.match(/^(\d+)\/(\d+)$/);
    if (!marker) throw new Error("Page marker is unavailable");
    return { currentPage: Number(marker[1]), totalPages: Number(marker[2]) };
  };
  const allControls = Array.from(section.querySelectorAll("a, button, [role='button']"));
  const explicitNext = section.querySelector("[data-qcc-page-next], button[aria-label='下一页'], a[aria-label='下一页'], .pagination-next, .next");
  const activePage = section.querySelector("[aria-current='page'], .pagination .active, .qcc-pagination .active, [class*='pagination'] .active");
  const pagination = activePage?.closest(".pagination, .qcc-pagination, [class*='pagination']")
    || explicitNext?.closest(".pagination, .qcc-pagination, [class*='pagination']")
    || null;
  const paginationControls = pagination ? Array.from(pagination.querySelectorAll("a, button, [role='button']")) : allControls;
  const next = explicitNext || paginationControls.find((control) => /^(?:>|下一页)$/.test(normalize(control.textContent, 40))) || null;
  const initialPageState = readPageState();
  if (!initialPageState) throw new Error("Page marker is unavailable");
  const { currentPage, totalPages } = initialPageState;
  if (!Number.isSafeInteger(currentPage) || !Number.isSafeInteger(totalPages) || currentPage < 1 || totalPages < 1 || currentPage > totalPages) {
    throw new Error("Page marker is invalid");
  }
  const pageMarkerBefore = `${currentPage}/${totalPages}`;
  const tableBefore = section.querySelector("table");
  const tableSignatureBefore = tableBefore ? normalize(tableBefore.textContent, 200000) : null;
  const nextDisabled = !next || next.hasAttribute("disabled") || next.getAttribute("aria-disabled") === "true" || /disabled/.test(next.className || "");
  if (nextDisabled) return { clicked: false, module, pageMarkerBefore, nextDisabled: true };
  const earliestCompletion = Date.now() + 3000;
  next.click();
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10000;
    const poll = () => {
      try {
        const pageState = readPageState();
        if (pageState && pageState.currentPage !== currentPage) {
          if (pageState.currentPage !== currentPage + 1 || pageState.totalPages !== totalPages) {
            reject(new Error("Page marker advanced unexpectedly"));
            return;
          }
          const tableAfter = section.querySelector("table");
          const tableChanged = tableSignatureBefore === null
            || (tableAfter && normalize(tableAfter.textContent, 200000) !== tableSignatureBefore);
          if (tableChanged && Date.now() >= earliestCompletion) {
            resolve({ clicked: true, module, pageMarkerBefore, nextDisabled: false });
            return;
          }
        }
        if (Date.now() >= deadline) {
          reject(new Error("Page marker did not advance"));
          return;
        }
        setTimeout(poll, 100);
      } catch (error) {
        return reject(error);
      }
    };
    setTimeout(poll, 50);
  });
}
