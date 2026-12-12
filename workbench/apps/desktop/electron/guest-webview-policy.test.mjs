import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { afterEach } from "node:test";

import { configureElectronDiagnosticWriter } from "./best-effort-diagnostics.mjs";

import {
  createLocalHtmlGuestWebviewRules,
  DEFAULT_GUEST_WEBVIEW_RULES,
  installGuestWebviewPolicy,
} from "./guest-webview-policy.mjs";

const PARTITION = "persist:local-html-preview";

afterEach(() => configureElectronDiagnosticWriter(null));

function fixture() {
  const embedder = new EventEmitter();
  const violations = [];
  const policy = installGuestWebviewPolicy({
    embedder,
    reportViolation: (code) => violations.push(code),
    rules: createLocalHtmlGuestWebviewRules(),
  });
  return { embedder, policy, violations };
}

function attachAttempt(embedder, {
  params = { partition: PARTITION, src: "file:///workspace/site/index.html" },
  preferences = {},
} = {}) {
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  embedder.emit("will-attach-webview", event, preferences, params);
  return { event, preferences };
}

function createGuest() {
  const guest = new EventEmitter();
  guest.closed = 0;
  guest.close = () => { guest.closed += 1; };
  guest.isDestroyed = () => false;
  guest.setWindowOpenHandler = (handler) => { guest.windowOpenHandler = handler; };
  return guest;
}

function navigation(url, isMainFrame = true) {
  return {
    isMainFrame,
    prevented: false,
    preventDefault() { this.prevented = true; },
    url,
  };
}

test("allows only the fixed local HTML partition and hardens accepted guests", () => {
  const { embedder, violations } = fixture();
  const preferences = {
    partition: PARTITION,
    preload: "/untrusted/preload.cjs",
  };
  const { event } = attachAttempt(embedder, { preferences });

  assert.equal(event.prevented, false);
  assert.deepEqual(preferences, {
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    partition: PARTITION,
    plugins: false,
    sandbox: true,
    webSecurity: true,
  });
  assert.deepEqual(violations, []);

  const rejected = attachAttempt(embedder, {
    params: { partition: "persist:forged", src: "file:///workspace/site/index.html" },
  });
  assert.equal(rejected.event.prevented, true);
  assert.deepEqual(violations, ["guest_webview_untrusted_partition"]);
});

test("hardens Electron-synthesized guest defaults without treating them as Renderer requests", () => {
  const { embedder, violations } = fixture();
  const params = {
    allowpopups: false,
    disablewebsecurity: false,
    nodeintegration: false,
    nodeintegrationinsubframes: false,
    partition: PARTITION,
    plugins: false,
    preload: "",
    src: "file:///workspace/site/index.html",
    webpreferences: "",
  };
  const preferences = {
    contextIsolation: false,
    nodeIntegration: false,
    sandbox: false,
    webSecurity: true,
  };
  const { event } = attachAttempt(embedder, { params, preferences });

  assert.equal(event.prevented, false);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.webSecurity, true);
  assert.deepEqual(violations, []);
});

test("accepts local HTML file URLs", () => {
  const cases = [
    "file:///D:/site/index.html?view=1#slide",
    "file:///workspace/site/INDEX.HTM",
  ];
  for (const src of cases) {
    const { embedder, violations } = fixture();
    assert.equal(attachAttempt(embedder, {
      params: { partition: PARTITION, src },
    }).event.prevented, false, src);
    assert.deepEqual(violations, [], src);
  }
});

test("rejects non-HTML files, remote or credentialed URLs, and loopback URLs without a port", () => {
  const cases = [
    "file:///workspace/private.txt",
    "file://foreign-host/workspace/index.html",
    "https://127.0.0.1:4312/render",
    "http://127.0.0.1/render",
    "http://user:password@127.0.0.1:4312/render",
    "http://example.com:4312/render",
    "data:text/html,unsafe",
  ];
  for (const src of cases) {
    const { embedder, violations } = fixture();
    assert.equal(attachAttempt(embedder, {
      params: { partition: PARTITION, src },
    }).event.prevented, true, src);
    assert.deepEqual(violations, ["guest_webview_untrusted_url"], src);
    assert.doesNotMatch(JSON.stringify(violations), /workspace|password|example/u);
  }
});

test("rejects Renderer-requested unsafe or arbitrary web preferences", () => {
  const cases = [
    { params: { partition: PARTITION, src: "file:///site/index.html", preload: "file:///bad.cjs" } },
    { params: { partition: PARTITION, src: "file:///site/index.html", webpreferences: "unknown=true" } },
    { params: { partition: PARTITION, src: "file:///site/index.html", nodeintegration: "true" } },
    { params: { partition: PARTITION, src: "file:///site/index.html", nodeintegrationinsubframes: "true" } },
    { params: { partition: PARTITION, src: "file:///site/index.html", disablewebsecurity: "true" } },
    { params: { partition: PARTITION, src: "file:///site/index.html", plugins: "true" } },
    { params: { partition: PARTITION, src: "file:///site/index.html", allowpopups: "true" } },
  ];
  for (const options of cases) {
    const { embedder, violations } = fixture();
    const result = attachAttempt(embedder, options);
    assert.equal(result.event.prevented, true);
    assert.equal(result.preferences.preload, undefined);
    assert.equal(result.preferences.nodeIntegration, false);
    assert.equal(result.preferences.contextIsolation, true);
    assert.deepEqual(violations, ["guest_webview_unsafe_preferences"]);
  }
});

test("keeps guest attachment denial authoritative when violation reporting fails", () => {
  const embedder = new EventEmitter();
  let reports = 0;
  const diagnostics = [];
  configureElectronDiagnosticWriter((record) => diagnostics.push(record));
  const policy = installGuestWebviewPolicy({
    embedder,
    reportViolation: () => {
      reports += 1;
      throw new Error("diagnostic sink unavailable");
    },
    rules: createLocalHtmlGuestWebviewRules(),
  });

  const preferences = { nodeIntegration: true };
  let attempt;
  assert.doesNotThrow(() => {
    attempt = attachAttempt(embedder, {
      params: {
        partition: PARTITION,
        src: "file:///site/index.html",
        nodeintegration: "true",
      },
      preferences,
    });
  });

  assert.equal(attempt.event.prevented, true);
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(reports, 1);
  assert.deepEqual(diagnostics.map((record) => record.operation), [
    "guest-webview.violation-report",
  ]);
  policy.dispose();
});

test("denies popups and keeps file guests inside the HTML file URL class", () => {
  const { embedder, violations } = fixture();
  attachAttempt(embedder);
  const guest = createGuest();
  embedder.emit("did-attach-webview", {}, guest);

  assert.deepEqual(guest.windowOpenHandler({ url: "https://example.com" }), { action: "deny" });
  const relativeHtml = navigation("file:///workspace/site/slides/next.html");
  guest.emit("will-frame-navigate", relativeHtml);
  assert.equal(relativeHtml.prevented, false);
  assert.equal(guest.closed, 0);

  const subframe = navigation("https://example.com/frame", false);
  guest.emit("will-frame-navigate", subframe);
  assert.equal(subframe.prevented, false);
  assert.equal(guest.closed, 0);

  const escaped = navigation("http://127.0.0.1:4312/render");
  guest.emit("will-frame-navigate", escaped);
  assert.equal(escaped.prevented, true);
  assert.equal(guest.closed, 1);
  assert.deepEqual(violations, ["guest_webview_navigation_blocked"]);
});

test("closes a guest on a disallowed programmatic top-level navigation", () => {
  const { embedder, violations } = fixture();
  attachAttempt(embedder);
  const guest = createGuest();
  embedder.emit("did-attach-webview", {}, guest);

  const programmatic = navigation("file:///workspace/site/private.txt");
  guest.emit("did-start-navigation", programmatic);
  guest.emit("will-redirect", navigation("https://example.com/also-blocked"));

  assert.equal(programmatic.prevented, true);
  assert.equal(guest.closed, 1);
  assert.deepEqual(violations, ["guest_webview_navigation_blocked"]);
});

test("keeps navigation denial terminal when reporting and guest close fail", () => {
  const embedder = new EventEmitter();
  let reports = 0;
  const diagnostics = [];
  configureElectronDiagnosticWriter((record) => diagnostics.push(record));
  const policy = installGuestWebviewPolicy({
    embedder,
    reportViolation: () => {
      reports += 1;
      throw new Error("diagnostic sink unavailable");
    },
    rules: createLocalHtmlGuestWebviewRules(),
  });
  attachAttempt(embedder);
  const guest = createGuest();
  guest.close = () => {
    guest.closed += 1;
    throw new Error("guest close unavailable");
  };
  embedder.emit("did-attach-webview", {}, guest);

  const first = navigation("file:///workspace/site/private.txt");
  const second = navigation("https://example.com/also-blocked");
  assert.doesNotThrow(() => guest.emit("did-start-navigation", first));
  assert.doesNotThrow(() => guest.emit("will-redirect", second));

  assert.equal(first.prevented, true);
  assert.equal(second.prevented, true);
  assert.equal(reports, 1);
  assert.equal(guest.closed, 1);
  assert.deepEqual(diagnostics.map((record) => record.operation), [
    "guest-webview.violation-report",
    "guest-webview.close",
  ]);
  policy.dispose();
});

test("fails closed for an attachment without a matching accepted creation", () => {
  const { embedder, violations } = fixture();
  const guest = createGuest();
  embedder.emit("did-attach-webview", {}, guest);

  assert.equal(guest.closed, 1);
  assert.deepEqual(violations, ["guest_webview_unpaired_attach"]);
});

test("dispose removes embedder and guest lifecycle listeners", () => {
  const { embedder, policy } = fixture();
  attachAttempt(embedder);
  const guest = createGuest();
  embedder.emit("did-attach-webview", {}, guest);

  policy.dispose();

  assert.equal(embedder.listenerCount("will-attach-webview"), 0);
  assert.equal(embedder.listenerCount("did-attach-webview"), 0);
  assert.equal(guest.listenerCount("will-frame-navigate"), 0);
  assert.equal(guest.listenerCount("will-redirect"), 0);
  assert.equal(guest.listenerCount("did-start-navigation"), 0);
  assert.equal(guest.listenerCount("destroyed"), 0);
});

test("the default rule table remains explicit and extensible", () => {
  assert.deepEqual(DEFAULT_GUEST_WEBVIEW_RULES.map(({ id, partition }) => ({ id, partition })), [
    { id: "local-html-preview-file", partition: PARTITION },
  ]);
  const deniedByDefault = new EventEmitter();
  const policy = installGuestWebviewPolicy({ embedder: deniedByDefault });
  assert.equal(attachAttempt(deniedByDefault, {
    params: { partition: PARTITION, src: "http://127.0.0.1:4312/render" },
  }).event.prevented, true);
  policy.dispose();
});
