import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { enforceBrowserCommandResponseBudget } from "./browser-command-response-budget.mjs";

const HOST = "127.0.0.1";
const COMMAND_PATH = "/v1/browser/commands";
const DEFAULT_AGENT_SESSION = "catalyst-agent-browser";
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_STOP_TIMEOUT_MS = 2_000;

export async function startBrowserToolServer({
  dispatch,
  dispatchNews,
  dispatchPrivateMarkets,
  dispatchPptPro,
  dispatchDataSourceCheck,
  dispatchArtifactCapability,
  dispatchVisualizationInspect,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  runDispatch = (operation) => operation(),
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
} = {}) {
  if (typeof dispatch !== "function") {
    throw new TypeError("Browser tool server requires a dispatch function.");
  }
  const token = randomBytes(32).toString("base64url");
  let accepting = true;
  let stopPromise = null;
  const activeRequests = new Set();
  const server = createServer((request, response) => {
    if (!accepting) {
      response.setHeader("connection", "close");
      writeJson(response, 503, {
        ok: false,
        error: "Browser tool server is stopping.",
      });
      return;
    }
    const operation = handleRequest({
      request,
      response,
      token,
      dispatch,
      dispatchNews,
      dispatchPrivateMarkets,
      dispatchPptPro,
      dispatchDataSourceCheck,
      dispatchArtifactCapability,
      dispatchVisualizationInspect,
      maxBodyBytes,
      runDispatch,
    });
    activeRequests.add(operation);
    void operation.finally(() => activeRequests.delete(operation));
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await listen(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    await close(server);
    throw new Error("Browser tool server did not expose a TCP address.");
  }
  return {
    url: `http://${HOST}:${address.port}`,
    token,
    stop() {
      if (stopPromise) return stopPromise;
      accepting = false;
      stopPromise = stopServer(server, activeRequests, stopTimeoutMs);
      return stopPromise;
    },
  };
}

async function handleRequest({
  request,
  response,
  token,
  dispatch,
  dispatchNews,
  dispatchPrivateMarkets,
  dispatchPptPro,
  dispatchDataSourceCheck,
  dispatchArtifactCapability,
  dispatchVisualizationInspect,
  maxBodyBytes,
  runDispatch,
}) {
  if (
    request.method !== "POST" ||
    (request.url !== COMMAND_PATH &&
      !(
        request.url === "/v1/visualizations/inspect" &&
        typeof dispatchVisualizationInspect === "function"
      ) &&
      !(
        request.url === "/v1/artifacts/capability" &&
        typeof dispatchArtifactCapability === "function"
      ) &&
      !(
        request.url === "/v1/ppt-pro/chat" &&
        typeof dispatchPptPro === "function"
      ))
  ) {
    writeJson(response, 404, { ok: false, error: "Not found." });
    return;
  }
  if (!authorized(request.headers.authorization, token)) {
    writeJson(response, 401, { ok: false, error: "Unauthorized." });
    return;
  }
  let body;
  try {
    body = await readJsonBody(
      request,
      request.url === "/v1/visualizations/inspect"
        ? 8 * maxBodyBytes
        : maxBodyBytes,
    );
  } catch (error) {
    const status = error?.code === "BODY_TOO_LARGE" ? 413 : 400;
    writeJson(response, status, {
      ok: false,
      error: status === 413 ? "Request body too large." : "Invalid JSON body.",
    });
    return;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    writeJson(response, 400, {
      ok: false,
      error: "Command body must be an object.",
    });
    return;
  }
  try {
    if (request.url === "/v1/visualizations/inspect") {
      writeJson(
        response,
        200,
        await runDispatch(() => dispatchVisualizationInspect(body)),
      );
      return;
    }
    if (request.url === "/v1/artifacts/capability") {
      if (Object.keys(body).length) {
        writeJson(response, 400, {
          ok: false,
          error: "Capability request must be empty.",
        });
        return;
      }
      const result = await runDispatch(() => dispatchArtifactCapability());
      writeJson(response, 200, {
        electronVisualizationInspectionV1:
          typeof dispatchVisualizationInspect === "function",
        completedArtifactCaptureV1: result?.completedArtifactCaptureV1 === true,
        ...(result?.completedArtifactCaptureV1 === true &&
        result?.inlineEvidenceLinksV1 === true
          ? { inlineEvidenceLinksV1: true }
          : {}),
        ...(result?.completedArtifactCaptureV1 === true &&
        result?.inlineEvidenceLinksV1 === true &&
        result?.calculationEvidenceV1 === true
          ? { calculationEvidenceV1: true }
          : {}),
      });
      return;
    }
    if (request.url === "/v1/ppt-pro/chat") {
      const result = await runDispatch(() => dispatchPptPro(body));
      writeJson(response, 200, result);
      return;
    }
    const result = await runDispatch(() =>
      dispatch({
        ...body,
        session: String(body.session || DEFAULT_AGENT_SESSION),
      }),
    );
    writeJson(response, 200, enforceBrowserCommandResponseBudget(body, result));
  } catch {
    writeJson(response, 500, {
      ok: false,
      error: "Electron browser command failed.",
    });
  }
}

function authorized(header, expectedToken) {
  const match = /^Bearer (.+)$/.exec(String(header || ""));
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

function readJsonBody(request, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        const error = new Error("Request body too large.");
        error.code = "BODY_TOO_LARGE";
        reject(error);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        return reject(error);
      }
    });
    request.once("error", reject);
  });
}

function writeJson(response, status, body) {
  if (response.destroyed || response.writableEnded) return;
  const payload = JSON.stringify(body ?? null);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    "content-type": "application/json; charset=utf-8",
  });
  response.end(payload);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function close(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function stopServer(server, activeRequests, timeoutMs) {
  const closed = close(server);
  server.closeIdleConnections?.();
  if (activeRequests.size > 0) {
    await waitForRequests(activeRequests, timeoutMs);
  }
  server.closeIdleConnections?.();
  if (activeRequests.size > 0) server.closeAllConnections?.();
  await closed;
}

function waitForRequests(activeRequests, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void Promise.allSettled([...activeRequests]).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
