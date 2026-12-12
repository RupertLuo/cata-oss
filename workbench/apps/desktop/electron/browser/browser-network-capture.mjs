// Owns network capture resources for one BrowserHost, across all of its pages.
// CDP owners outlive bounded command waiters: only settlement reopens admission.
import { recordElectronBestEffortFailure } from "../best-effort-diagnostics.mjs";

const BLANK_PAGE = "about:blank";
const NETWORK_CAPTURE_ENTRY_LIMIT = 300;
const NETWORK_CAPTURE_BODY_LIMIT = 1024 * 1024;
const NETWORK_CAPTURE_BODY_FETCH_LIMIT = 8;
const NETWORK_CAPTURE_RETAINED_BYTES_LIMIT = 15 * 1024 * 1024;
const NETWORK_CAPTURE_BODY_FETCH_TIMEOUT_MS = 5_000;

export function createNetworkCaptureState() {
  return {
    bodyFetches: new Set(),
    entries: [],
    generation: 0,
    listener: null,
    pattern: "",
    requests: new Map(),
    retainedBytes: 0,
  };
}

export class BrowserNetworkCapture {
  constructor(options = {}) {
    this.networkBodyFetchTimeoutMs =
      Number.isFinite(options.networkBodyFetchTimeoutMs) &&
      options.networkBodyFetchTimeoutMs > 0
        ? options.networkBodyFetchTimeoutMs
        : NETWORK_CAPTURE_BODY_FETCH_TIMEOUT_MS;
    this.networkCaptureBodyFetches = new Set();
    this.networkCaptureEntries = [];
    this.networkCaptureRetainedBytes = 0;
    this.activeNetworkCapture = null;
  }

  async start(page, pattern = "") {
    const capture = page.networkCapture;
    const dbg = page.view.webContents.debugger;
    let owner = null;
    try {
      if (
        this.activeNetworkCapture ||
        this.networkCaptureBodyFetches.size > 0
      ) {
        return {
          ok: false,
          error: "Another network capture still owns browser resources",
        };
      }
      owner = { capture, cleanupPromise: null, enableOwner: null, page };
      this.activeNetworkCapture = owner;
      if (capture.listener) dbg.removeListener("message", capture.listener);
      resetNetworkCapture(this, capture);
      const captureGeneration = capture.generation;
      if (!page.view.webContents.getURL()) {
        await page.view.webContents.loadURL(BLANK_PAGE);
      }
      if (
        this.activeNetworkCapture !== owner ||
        capture.generation !== captureGeneration
      ) {
        throw new Error("Network capture was superseded during page setup");
      }
      if (!dbg.isAttached()) dbg.attach("1.3");
      capture.pattern = String(pattern || "");
      capture.listener = (_event, method, params = {}) => {
        if (capture.generation !== captureGeneration) return;
        if (method === "Network.requestWillBeSent") {
          const request = params.request || {};
          const url = String(request.url || "");
          if (capture.pattern && !url.includes(capture.pattern)) return;
          const entry = {
            url,
            method: String(request.method || "GET"),
            requestHeaders: request.headers || {},
            requestBodyPreview:
              typeof request.postData === "string"
                ? request.postData.slice(0, NETWORK_CAPTURE_BODY_LIMIT)
                : undefined,
            timestamp: Date.now(),
          };
          trackNetworkEntry(this, capture, entry);
          capture.entries.push(entry);
          capture.requests.set(params.requestId, entry);
          trimNetworkCapture(this, capture);
          return;
        }
        const entry = capture.requests.get(params.requestId);
        if (!entry) return;
        if (method === "Network.responseReceived") {
          const response = params.response || {};
          updateNetworkEntry(this, capture, entry, () => {
            entry.responseStatus = Number(response.status || 0);
            entry.responseContentType = String(response.mimeType || "");
            entry.responseHeaders = response.headers || {};
          });
          return;
        }
        if (method === "Network.loadingFinished") {
          if (Number(params.encodedDataLength) > NETWORK_CAPTURE_BODY_LIMIT) {
            updateNetworkEntry(this, capture, entry, () => {
              entry.responseBodyFullSize = Number(params.encodedDataLength);
              entry.responseBodyTruncated = true;
            });
            capture.requests.delete(params.requestId);
            return;
          }
          if (
            this.networkCaptureBodyFetches.size >=
            NETWORK_CAPTURE_BODY_FETCH_LIMIT
          ) {
            capture.requests.delete(params.requestId);
            return;
          }
          let bodyOwner = dbg.sendCommand("Network.getResponseBody", {
            requestId: params.requestId,
          });
          bodyOwner = bodyOwner.finally(() => {
            this.networkCaptureBodyFetches.delete(bodyOwner);
          });
          this.networkCaptureBodyFetches.add(bodyOwner);
          const bodyFetch = withPromiseTimeout(
            bodyOwner,
            this.networkBodyFetchTimeoutMs,
          )
            .then((result = {}) => {
              if (
                capture.generation !== captureGeneration ||
                typeof result.body !== "string"
              )
                return;
              updateNetworkEntry(this, capture, entry, () => {
                const fullSize = result.body.length;
                const preview = result.body.slice(
                  0,
                  NETWORK_CAPTURE_BODY_LIMIT,
                );
                entry.responsePreview = result.base64Encoded
                  ? `base64:${preview}`
                  : preview;
                entry.responseBodyFullSize = fullSize;
                entry.responseBodyTruncated =
                  fullSize > NETWORK_CAPTURE_BODY_LIMIT;
              });
            })
            .catch((error) => {
              // error-policy: best-effort response-body capture leaves response metadata authoritative
              recordElectronBestEffortFailure("browser.network.body", error);
            })
            .finally(() => {
              capture.bodyFetches.delete(bodyFetch);
              capture.requests.delete(params.requestId);
            });
          capture.bodyFetches.add(bodyFetch);
          return;
        }
        if (method === "Network.loadingFailed")
          capture.requests.delete(params.requestId);
      };
      dbg.on("message", capture.listener);
      owner.enableOwner = dbg.sendCommand("Network.enable", {
        maxPostDataSize: NETWORK_CAPTURE_BODY_LIMIT,
        maxResourceBufferSize: NETWORK_CAPTURE_BODY_LIMIT,
        maxTotalBufferSize: NETWORK_CAPTURE_RETAINED_BYTES_LIMIT,
      });
      await owner.enableOwner;
      if (
        this.activeNetworkCapture !== owner ||
        capture.generation !== captureGeneration
      ) {
        throw new Error(
          "Network capture was superseded while enabling the producer",
        );
      }
      return { ok: true, data: { started: true, pattern: capture.pattern } };
    } catch (error) {
      if (owner) await cleanupNetworkCapture(this, owner);
      return { ok: false, error: error?.message || String(error) };
    }
  }

  async read(page) {
    const capture = page.networkCapture;
    const owner = this.activeNetworkCapture;
    if (!owner || owner.capture !== capture) {
      return {
        ok: false,
        error: "This page does not own an active network capture",
      };
    }
    await Promise.allSettled([...capture.bodyFetches]);
    const entries = capture.entries.slice();
    await cleanupNetworkCapture(this, owner);
    return { ok: true, data: entries };
  }

  close(page) {
    const owner = this.activeNetworkCapture;
    if (owner?.page === page) {
      void cleanupNetworkCapture(this, owner);
    } else {
      resetNetworkCapture(this, page.networkCapture);
    }
  }
}

function trackNetworkEntry(coordinator, capture, entry) {
  const retainedBytes = Buffer.byteLength(JSON.stringify(entry));
  Object.defineProperty(entry, "retainedBytes", {
    configurable: true,
    enumerable: false,
    value: retainedBytes,
    writable: true,
  });
  capture.retainedBytes += retainedBytes;
  coordinator.networkCaptureEntries.push({ capture, entry });
  coordinator.networkCaptureRetainedBytes += retainedBytes;
}

function updateNetworkEntry(coordinator, capture, entry, update) {
  if (!capture.entries.includes(entry)) return;
  capture.retainedBytes = Math.max(
    0,
    capture.retainedBytes - entry.retainedBytes,
  );
  coordinator.networkCaptureRetainedBytes = Math.max(
    0,
    coordinator.networkCaptureRetainedBytes - entry.retainedBytes,
  );
  update();
  entry.retainedBytes = Buffer.byteLength(JSON.stringify(entry));
  capture.retainedBytes += entry.retainedBytes;
  coordinator.networkCaptureRetainedBytes += entry.retainedBytes;
  trimNetworkCapture(coordinator, capture);
}

function trimNetworkCapture(coordinator, capture) {
  while (capture.entries.length > NETWORK_CAPTURE_ENTRY_LIMIT) {
    removeNetworkEntry(coordinator, capture, capture.entries[0]);
  }
  while (
    coordinator.networkCaptureRetainedBytes >
    NETWORK_CAPTURE_RETAINED_BYTES_LIMIT
  ) {
    const oldest = coordinator.networkCaptureEntries[0];
    if (!oldest) break;
    removeNetworkEntry(coordinator, oldest.capture, oldest.entry);
  }
}

function removeNetworkEntry(coordinator, capture, entry) {
  if (!entry) return;
  const captureIndex = capture.entries.indexOf(entry);
  if (captureIndex >= 0) capture.entries.splice(captureIndex, 1);
  const coordinatorIndex = coordinator.networkCaptureEntries.findIndex(
    (candidate) => candidate.entry === entry,
  );
  if (coordinatorIndex >= 0)
    coordinator.networkCaptureEntries.splice(coordinatorIndex, 1);
  capture.retainedBytes = Math.max(
    0,
    capture.retainedBytes - entry.retainedBytes,
  );
  coordinator.networkCaptureRetainedBytes = Math.max(
    0,
    coordinator.networkCaptureRetainedBytes - entry.retainedBytes,
  );
  for (const [requestId, pending] of capture.requests) {
    if (pending === entry) capture.requests.delete(requestId);
  }
}

function releaseNetworkEntries(coordinator, capture) {
  for (const entry of [...capture.entries])
    removeNetworkEntry(coordinator, capture, entry);
}

function resetNetworkCapture(coordinator, capture) {
  capture.generation += 1;
  releaseNetworkEntries(coordinator, capture);
  capture.requests.clear();
  capture.pattern = "";
}

function cleanupNetworkCapture(coordinator, owner) {
  if (owner.cleanupPromise) return owner.cleanupPromise;
  const { capture, page } = owner;
  if (capture.listener) {
    page.view.webContents.debugger.removeListener("message", capture.listener);
    capture.listener = null;
  }
  resetNetworkCapture(coordinator, capture);
  const enableSettlement = owner.enableOwner
    ? Promise.allSettled([owner.enableOwner])
    : Promise.resolve();
  const disableOwner = enableSettlement
    .then(() => page.view.webContents.debugger.sendCommand("Network.disable"))
    .finally(() => {
      if (coordinator.activeNetworkCapture === owner)
        coordinator.activeNetworkCapture = null;
    });
  owner.cleanupPromise = withPromiseTimeout(
    disableOwner,
    coordinator.networkBodyFetchTimeoutMs,
  ).catch((error) => {
    // error-policy: best-effort disable diagnostics cannot release the producer owner before CDP settles
    recordElectronBestEffortFailure("browser.network.disable", error);
  });
  return owner.cleanupPromise;
}

function withPromiseTimeout(operation, timeoutMs) {
  let timer;
  return Promise.race([
    operation,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Browser network body read timed out.")),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
