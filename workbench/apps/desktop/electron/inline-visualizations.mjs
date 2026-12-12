// Immutable artifact -> isolated guest. No model HTML enters the workbench DOM or a file:// URL.
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
export const INLINE_VIS_PARTITION = "catalyst-inline-visualizations-v1";
export const INLINE_VIS_SCHEME = "cata-vis";
export const INLINE_VIS_MAX_BYTES = 1024 * 1024;
export const INLINE_VIS_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";

export function validateVisualizationReference(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) => !["version", "path", "digest", "title"].includes(key),
    )
  )
    throw new Error("Invalid visualization reference.");
  if (
    value.version !== 1 ||
    typeof value.path !== "string" ||
    value.path.length > 512 ||
    !value.path.endsWith(".html") ||
    value.path.includes("\\") ||
    value.path
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
    /^[a-z]+:/i.test(value.path) ||
    !/^[a-f0-9]{64}$/.test(value.digest) ||
    typeof value.title !== "string" ||
    value.title.length > 160
  )
    throw new Error("Invalid visualization reference.");
  return value;
}

export async function readVisualizationArtifact(
  requestLocalBackend,
  threadId,
  reference,
) {
  validateVisualizationReference(reference);
  if (typeof threadId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId))
    throw new Error("Conversation is required.");
  const read = async (path) => {
    const response = await requestLocalBackend({
      method: "GET",
      path,
      headers: [],
    });
    if (
      !response ||
      response.status !== 200 ||
      typeof response.body !== "string" ||
      response.body.length > 32 * 1024 * 1024
    )
      throw new Error("Visualization source is unavailable.");
    return JSON.parse(Buffer.from(response.body, "base64").toString("utf8"));
  };
  const catalog = await read("/v1/artifacts");
  const artifact = catalog.data?.find(
    (item) =>
      item.provenance?.threadId === threadId &&
      item.sourceRelativePath === reference.path &&
      item.digest === reference.digest &&
      item.completionStatus === "complete",
  );
  if (
    !artifact ||
    artifact.size > INLINE_VIS_MAX_BYTES ||
    !artifact.name?.toLowerCase().endsWith(".html")
  )
    throw new Error("Visualization snapshot is not ready or is too large.");
  const content = await read(
    `/v1/artifacts/${encodeURIComponent(artifact.id)}/content`,
  );
  if (
    content.artifactId !== artifact.id ||
    content.digest !== reference.digest ||
    typeof content.contentBase64 !== "string" ||
    content.contentBase64.length > 4 * Math.ceil(INLINE_VIS_MAX_BYTES / 3)
  )
    throw new Error("Visualization snapshot does not match.");
  const bytes = Buffer.from(content.contentBase64, "base64");
  if (
    bytes.length > INLINE_VIS_MAX_BYTES ||
    bytes.length !== artifact.size ||
    createHash("sha256").update(bytes).digest("hex") !== reference.digest
  )
    throw new Error("Visualization snapshot integrity failed.");
  return { artifactId: artifact.id, html: bytes.toString("utf8") };
}

export function createInlineVisualizationHost({
  session,
  requestLocalBackend,
  app,
  maxGuests = 3,
}) {
  const entries = new Map();
  const guests = new Map();
  let partition;
  let monitor;
  let opening = 0;
  function remove(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    for (const [guest, binding] of guests)
      if (binding.id === id) {
        guests.delete(guest);
        // webContents.close() on an attached visible guest can close its embedder. Crash only
        // the isolated renderer; the workbench receives render-process-gone and unmounts it.
        if (!guest.isDestroyed()) guest.forcefullyCrashRenderer();
      }
  }
  function initialize() {
    if (partition) return;
    partition = session.fromPartition(INLINE_VIS_PARTITION, { cache: false });
    partition.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    partition.setPermissionCheckHandler(() => false);
    partition.on("will-download", (event) => event.preventDefault());
    partition.webRequest.onBeforeRequest((details, callback) =>
      callback({
        cancel:
          details.resourceType !== "mainFrame" ||
          ![...entries.values()].some((entry) => entry.url === details.url),
      }),
    );
    partition.protocol.handle(INLINE_VIS_SCHEME, (request) => {
      const entry = [...entries.values()].find(
        (entry) => entry.url === request.url,
      );
      if (!entry || request.method !== "GET")
        return new Response("Unavailable", { status: 404 });
      return new Response(entry.html, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": INLINE_VIS_CSP,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    });
    // Native Main remains responsive when guest JS is wedged. Bound memory and sustained CPU;
    // users can also close a visualization without waiting for any guest event loop.
    monitor = setInterval(() => {
      const metrics = app?.getAppMetrics?.() ?? [];
      for (const [guest, binding] of guests) {
        if (guest.isDestroyed()) {
          guests.delete(guest);
          continue;
        }
        const metric = metrics.find(
          (metric) => metric.pid === guest.getOSProcessId(),
        );
        const cpuTime = metric?.cpu?.cumulativeCPUUsage ?? 0;
        binding.hot = cpuTime - binding.lastCpu > 1.5 ? binding.hot + 1 : 0;
        binding.lastCpu = cpuTime;
        if (
          (metric?.memory?.workingSetSize ?? 0) > 256 * 1024 ||
          binding.hot >= 5
        )
          remove(binding.id);
      }
    }, 2000);
    monitor.unref?.();
  }
  return {
    // Main-only draft registration for native inspection; never exposed as Renderer IPC.
    openDraft(owner, html) {
      initialize();
      if (typeof html !== "string" || Buffer.byteLength(html) > INLINE_VIS_MAX_BYTES)
        throw new Error("Visualization draft is too large.");
      if (owner.isDestroyed() || entries.size + opening >= maxGuests)
        throw new Error("Visualization preview is unavailable.");
      const id = randomUUID();
      const url = `${INLINE_VIS_SCHEME}://${id}/index.html`;
      entries.set(id, { id, url, html, owner: owner.id });
      return { id, url, partition: INLINE_VIS_PARTITION };
    },
    async open(owner, { threadId, reference }) {
      initialize();
      if (entries.size + opening >= maxGuests)
        throw new Error("Close another visualization before opening this one.");
      opening++;
      try {
        const content = await readVisualizationArtifact(
          requestLocalBackend,
          threadId,
          reference,
        );
        if (owner.isDestroyed()) throw new Error("Conversation window closed.");
        const id = randomUUID();
        const url = `${INLINE_VIS_SCHEME}://${id}/index.html`;
        entries.set(id, { ...content, id, url, owner: owner.id });
        return {
          id,
          url,
          artifactId: content.artifactId,
          partition: INLINE_VIS_PARTITION,
        };
      } finally {
        opening--;
      }
    },
    close(owner, id) {
      if (entries.get(id)?.owner === owner.id) remove(id);
    },
    theme(owner, id, theme) {
      if (
        !["light", "dark"].includes(theme) ||
        entries.get(id)?.owner !== owner.id
      )
        return;
      entries.get(id).theme = theme;
      for (const [guest, binding] of guests)
        if (binding.id === id && !guest.isDestroyed())
          guest.send("cata-visualization:theme", theme);
    },
    bind(owner) {
      const attached = (_event, guest) => {
        if (guest.session !== partition) return;
        let bound = false;
        const bind = (url = guest.getURL()) => {
          if (!url || url === "about:blank") return;
          const entry = [...entries.values()].find(
            (entry) => entry.url === url && entry.owner === owner.id,
          );
          if (!entry) {
            if (!guest.isDestroyed()) guest.forcefullyCrashRenderer();
            return;
          }
          if (!bound) {
            bound = true;
            guests.set(guest, { id: entry.id, hot: 0, lastCpu: 0 });
          }
        };
        guest.on("did-start-navigation", (event) => {
          if (event.isMainFrame) bind(event.url);
        });
        guest.on("dom-ready", () => {
          bind();
          const entry = entries.get(guests.get(guest)?.id);
          if (entry?.theme) guest.send("cata-visualization:theme", entry.theme);
        });
        guest.on("unresponsive", () => {
          const binding = guests.get(guest);
          if (binding) remove(binding.id);
        });
        guest.once("destroyed", () => guests.delete(guest));
      };
      owner.on("did-attach-webview", attached);
      owner.once("destroyed", () => {
        for (const entry of entries.values())
          if (entry.owner === owner.id) remove(entry.id);
      });
      return {
        id: "inline-visualization-v1",
        partition: INLINE_VIS_PARTITION,
        preload: fileURLToPath(
          new URL("./inline-visualization-preload.cjs", import.meta.url),
        ),
        terminate: (guest) => guest.forcefullyCrashRenderer(),
        allowsUrl: (url) =>
          [...entries.values()].some(
            (entry) => entry.url === url && entry.owner === owner.id,
          ),
      };
    },
    dispose() {
      clearInterval(monitor);
      for (const id of entries.keys()) remove(id);
    },
  };
}
