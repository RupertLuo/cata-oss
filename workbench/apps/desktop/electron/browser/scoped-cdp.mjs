// A private, owner-bound CDP endpoint. Never exposes Electron's app/renderer targets.
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";

export async function createScopedCdp(host, owner) {
  const key = randomUUID();
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path: `/${key}`,
    maxPayload: 16 * 1024 * 1024,
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  server.on("connection", (socket) => {
    const attached = new Map();
    const auxiliary = new Map();
    let autoAttach = false;
    const send = (message) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(message));
    };
    const info = (page) => ({
      targetId: page.pageId,
      type: "page",
      title: page.title || "",
      url: page.url || "about:blank",
      attached: true,
      canAccessOpener: false,
      browserContextId: "cata",
    });
    const owned = (id) =>
      host.pagesForRoot(owner).find((page) => page.pageId === id);
    const attach = async (page) => {
      if (attached.has(page.pageId)) return page.pageId;
      const debug = page.view.webContents.debugger;
      if (!debug.isAttached()) debug.attach("1.3");
      await debug.sendCommand("Emulation.setFocusEmulationEnabled", {
        enabled: true,
      });
      const tree = await debug.sendCommand("Page.getFrameTree");
      const frameId = tree.frameTree.frame.id;
      const listener = (_event, method, params, childId) => {
        const mapped = replaceId(params, frameId, page.pageId);
        if (method.startsWith("Target.") && mapped.sessionId)
          mapped.sessionId = `${page.pageId}/${mapped.sessionId}`;
        send({
          method,
          params: mapped,
          sessionId: childId ? `${page.pageId}/${childId}` : page.pageId,
        });
      };
      debug.on("message", listener);
      attached.set(page.pageId, { page, debug, listener, frameId });
      send({
        method: "Target.attachedToTarget",
        params: {
          sessionId: page.pageId,
          targetInfo: info(page),
          waitingForDebugger: false,
        },
      });
      return page.pageId;
    };
    const detach = (id) => {
      const entry = attached.get(id);
      if (!entry) return;
      entry.debug.removeListener("message", entry.listener);
      attached.delete(id);
      send({
        method: "Target.detachedFromTarget",
        params: { sessionId: id, targetId: id },
      });
    };
    const changed = ({ type, page }) => {
      if (page.ownerSession !== owner) return;
      if (type === "created" && autoAttach)
        void attach(page).catch((error) => {
          recordElectronBestEffortFailure("browser.cdp.attach", error);
          socket.close(1011, "Tab attachment failed");
        });
      if (type === "closed") detach(page.pageId);
    };
    socket.on("error", (error) =>
      recordElectronBestEffortFailure("browser.cdp.socket", error),
    );
    host.pageEvents.on("change", changed);
    socket.on("close", () => {
      host.pageEvents.off("change", changed);
      for (const id of attached.keys()) detach(id);
    });
    socket.on("message", async (bytes) => {
      let request;
      try {
        request = JSON.parse(String(bytes));
        const { method, params = {}, sessionId } = request;
        let result;
        if (method === "Target.attachToBrowserTarget")
          result = { sessionId: "client-browser" };
        else if (
          method === "Target.attachToTarget" &&
          sessionId === "client-browser"
        ) {
          const page = owned(params.targetId);
          if (!page) throw new Error("Unknown tab");
          const alias = randomUUID();
          auxiliary.set(alias, page.pageId);
          result = { sessionId: alias };
        } else if (
          method === "Target.detachFromTarget" &&
          sessionId === "client-browser"
        ) {
          auxiliary.delete(params.sessionId);
          result = {};
        } else if (sessionId) {
          const [id, childId] = (auxiliary.get(sessionId) || sessionId).split(
            "/",
          );
          const entry = attached.get(id);
          if (!entry || !owned(id))
            throw new Error("Tab is closed or belongs to another task.");
          if (method === "Target.getTargetInfo")
            result = { targetInfo: info(entry.page) };
          else if (
            method === "Page.navigate" &&
            !/^(https?:|about:blank$)/.test(params.url)
          )
            throw new Error(
              "Only HTTP(S) and about:blank navigation is supported.",
            );
          else {
            const nativeParams = replaceId(params, id, entry.frameId);
            if (
              method.startsWith("Target.") &&
              typeof nativeParams.sessionId === "string"
            )
              nativeParams.sessionId = nativeParams.sessionId.replace(
                `${id}/`,
                "",
              );
            result = replaceId(
              await entry.debug.sendCommand(method, nativeParams, childId),
              entry.frameId,
              id,
            );
          }
        } else if (method === "Browser.getVersion")
          result = {
            protocolVersion: "1.3",
            product: `Chrome/${process.versions.chrome || "143.0.0.0"}`,
            revision: "cata",
            userAgent: host.electronSession.getUserAgent?.() || "Cata",
            jsVersion: process.versions.v8,
          };
        else if (method === "Target.setAutoAttach") {
          autoAttach = params.autoAttach;
          if (autoAttach)
            await Promise.all(host.pagesForRoot(owner).map(attach));
          result = {};
        } else if (method === "Target.setDiscoverTargets") result = {};
        else if (method === "Target.getTargets")
          result = { targetInfos: host.pagesForRoot(owner).map(info) };
        else if (method === "Target.getTargetInfo" && !params.targetId)
          result = {
            targetInfo: {
              targetId: "cata-browser",
              type: "browser",
              title: "Cata",
              url: "",
              attached: true,
            },
          };
        else if (method === "Target.getTargetInfo") {
          const page = owned(params.targetId);
          if (!page) throw new Error("Unknown tab");
          result = { targetInfo: info(page) };
        } else if (method === "Target.attachToTarget") {
          const page = owned(params.targetId);
          if (!page) throw new Error("Unknown tab");
          result = { sessionId: await attach(page) };
        } else if (method === "Target.detachFromTarget") {
          detach(params.sessionId);
          result = {};
        } else if (method === "Target.createTarget") {
          if (params.url !== "about:blank")
            throw new Error("Create a blank tab, then navigate it.");
          const page = host.ensurePage(`${owner}:tab:${randomUUID()}`, {
            ownerSession: owner,
            source: "agent",
            deferAttach: true,
          });
          await page.view.webContents.loadURL("about:blank");
          if (autoAttach) await attach(page);
          result = { targetId: page.pageId };
        } else if (method === "Target.closeTarget") {
          const page = owned(params.targetId);
          if (!page) throw new Error("Unknown tab");
          host.closeSession(page.session);
          result = { success: true };
        } else throw new Error(`Unsupported browser command: ${method}`);
        send({ id: request.id, sessionId: request.sessionId, result });
      } catch (error) {
        send({
          id: request?.id,
          sessionId: request?.sessionId,
          error: { code: -32000, message: String(error.message) },
        });
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}/${key}`,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function replaceId(value, from, to) {
  if (value === from) return to;
  if (Array.isArray(value))
    return value.map((item) => replaceId(item, from, to));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        replaceId(item, from, to),
      ]),
    );
  return value;
}
