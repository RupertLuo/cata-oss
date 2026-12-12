// Runs inside the isolated browser REPL, never inside a visited page.
export function installBrowserClient(call, output) {
  const encode = (value) => {
    if (typeof value === "function") return { $function: value.toString() };
    if (value instanceof RegExp)
      return { $regex: value.source, flags: value.flags };
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, encode(v)]),
      );
    return value;
  };
  const request = (method, params = {}) => call({ method, ...encode(params) });
  const chains = [
    "getByRole",
    "getByText",
    "getByLabel",
    "getByPlaceholder",
    "getByTestId",
    "getByAltText",
    "getByTitle",
    "locator",
    "frameLocator",
    "filter",
    "first",
    "last",
    "nth",
  ];
  const actions = [
    "click",
    "dblclick",
    "fill",
    "press",
    "check",
    "uncheck",
    "setChecked",
    "selectOption",
    "hover",
    "focus",
    "count",
    "innerText",
    "textContent",
    "allTextContents",
    "getAttribute",
    "inputValue",
    "isVisible",
    "isEnabled",
    "isChecked",
    "waitFor",
    "scrollIntoViewIfNeeded",
  ];
  function locator(id, steps = []) {
    const result = {};
    for (const name of chains)
      result[name] = (...args) => locator(id, [...steps, { name, args }]);
    for (const name of actions)
      result[name] = (...args) =>
        request("locator", { id, steps, action: name, args });
    return result;
  }
  function tab(id) {
    if (typeof id !== "string" || !id)
      throw new Error("A tab ID from tabs.list() or tabs.new() is required.");
    const page = { id };
    for (const name of [
      "goto",
      "back",
      "forward",
      "reload",
      "close",
      "title",
      "url",
      "markDeliverable",
      "markHandoff",
    ])
      page[name] = (...args) => request(`tab.${name}`, { id, args });
    page.screenshot = async (options = {}) => {
      const result = await request("tab.screenshot", { id, args: [options] });
      return Uint8Array.from(atob(result.data), (c) => c.charCodeAt(0));
    };
    page.playwright = locator(id);
    page.playwright.domSnapshot = () => request("tab.domSnapshot", { id });
    page.playwright.evaluate = (fn, arg) =>
      request("tab.evaluate", { id, args: [fn, arg] });
    page.playwright.waitForLoadState = (...args) =>
      request("tab.waitForLoadState", { id, args });
    page.playwright.waitForURL = (...args) =>
      request("tab.waitForURL", { id, args });
    page.playwright.expectNavigation = async (action, options = {}) => {
      const navigation = request("tab.expectNavigation", {
        id,
        args: [options],
      });
      navigation.catch(() => {});
      const value = await action();
      await navigation;
      return value;
    };
    page.getJsDialog = async () => {
      const dialog = await request("tab.getJsDialog", { id });
      return dialog
        ? {
            ...dialog,
            accept: (text) => request("dialog.accept", { id, args: [text] }),
            dismiss: () => request("dialog.dismiss", { id }),
          }
        : undefined;
    };
    page.dom_cua = Object.fromEntries(
      [
        "get_visible_dom",
        "click",
        "double_click",
        "scroll",
        "type",
        "keypress",
      ].map((name) => [
        name,
        (params) => request(`dom.${name}`, { id, params }),
      ]),
    );
    page.capabilities = { list: async () => [] };
    page.cua = Object.fromEntries(
      [
        "click",
        "double_click",
        "move",
        "drag",
        "scroll",
        "keypress",
        "type",
      ].map((name) => [
        name,
        (params) => request(`cua.${name}`, { id, params }),
      ]),
    );
    page.cua.keyPress = page.cua.keypress;
    return page;
  }
  const browser = {
    id: "iab",
    nameSession: (name) => request("browser.nameSession", { name }),
    tabs: {
      list: () => request("tabs.list"),
      new: async () => tab((await request("tabs.new")).id),
      get: async (id) => {
        await request("tabs.get", { id });
        return tab(id);
      },
      selected: async () => {
        const result = await request("tabs.selected");
        return result ? tab(result.id) : null;
      },
    },
    capabilities: { list: async () => [] },
  };
  const getBrowser = async (id = "iab") => {
    if (id !== "iab")
      throw new Error(
        "This Cata installation provides the in-app browser (iab) only.",
      );
    return browser;
  };
  globalThis.agent = {
    browsers: {
      list: async () => [{ id: "iab", name: "Cata in-app browser" }],
      get: getBrowser,
      getDefault: () => getBrowser(),
      getForUrl: () => getBrowser(),
    },
  };
  globalThis.browser = browser;
  globalThis.cua = {
    getBrowser: async () => browser,
    getTab: async (id, options = {}) =>
      (await getBrowser(options.browser || "iab")).tabs.get(id),
    createBrowserTab: async (id, url, options = {}) => {
      const page = await (await getBrowser(id)).tabs.new();
      if (url && url !== "about:blank") await page.goto(url);
      if (options.visible) await request("tabs.select", { id: page.id });
      return page;
    },
    getState: async () => ({
      browsers: [{ id: "iab", tabs: await browser.tabs.list() }],
    }),
  };
  globalThis.nodeRepl = {
    write: (value) =>
      output({
        type: "text",
        text:
          typeof value === "string"
            ? value
            : (JSON.stringify(value) ?? String(value)),
      }),
    emitImage: async (value) => {
      if (!(value instanceof Uint8Array))
        throw new Error(
          "emitImage expects bytes returned by tab.screenshot().",
        );
      let binary = "";
      for (let i = 0; i < value.length; i += 8192)
        binary += String.fromCharCode(...value.subarray(i, i + 8192));
      output({ type: "image", mimeType: "image/png", data: btoa(binary) });
    },
  };
}
