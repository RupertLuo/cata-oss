import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ERROR_SURFACE_RULES,
  replayBaselineCandidates,
  scanErrorSurfaces,
  validateErrorSurfaceAudit,
} from "./error-surface-policy.mjs";
import { classifyReviewedCandidate } from "./generate-error-surface-audit.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const temporaryRoots = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-error-policy-"));
  temporaryRoots.push(root);
  for (const [relativePath, source] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source, "utf8");
  }
  return root;
}

test("rejects caught LocalApiError code degradation", () => {
  const root = fixture({
    "apps/desktop/src/state.ts": `
      async function load() {
        try { await localApi.load(); }
        catch (error) {
          state.errorCode = error instanceof LocalApiError ? error.code : "request_failed";
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.localApiCodeDegradation],
  );
});

test("allows exact LocalApiError codes used only for control flow", () => {
  const root = fixture({
    "apps/desktop/src/state.ts": `
      async function load() {
        try { await localApi.load(); }
        catch (error) {
          if (!(error instanceof LocalApiError) || error.code !== "revision_conflict") throw error;
          await refreshAuthoritativeState();
        }
      }
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("allows returned Office failed results with exact runtime imports and aliases", () => {
  const root = fixture({
    "office/engine/apps/docs/src/main/result.ts": `
      import { failed as failure } from '@genoffice/office-runtime';
      async function open() {
        try { await read(); }
        catch {
          if (unrecoverable) throw new Error('unrecoverable');
          return failure(diagnostic);
        }
      }
    `,
  });
  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("rejects impostor Office imports, shadowing and incomplete failure propagation", () => {
  const cases = [
    [`import { failed } from 'other-runtime';`, `return failed(diagnostic);`],
    [`import type { failed } from '@genoffice/office-runtime';`, `return failed(diagnostic);`],
    [`import { type failed } from '@genoffice/office-runtime';`, `return failed(diagnostic);`],
    [`function failed() { return { status: 'success' }; }`, `return failed(diagnostic);`],
    [`import { failed } from '@genoffice/office-runtime';`, `const failed = () => true; return failed();`],
    [`import { failed } from '@genoffice/office-runtime';`, `if (ready) return failed(diagnostic);`],
    [`import { failed } from '@genoffice/office-runtime';`, `const later = () => failed(diagnostic); return later();`],
    [`import { failed } from '@genoffice/office-runtime';`, `failed(diagnostic); return null;`],
    [`import { failed } from '@genoffice/office-runtime';`, `try { return failed(diagnostic); } finally { return null; }`],
    [`import { failed } from '@genoffice/office-runtime';`, `for (const failed of callbacks) { return failed(diagnostic); }`],
  ];
  for (const [imports, body] of cases) {
    const root = fixture({
      "office/engine/apps/docs/src/main/result.ts": `
        ${imports}
        async function open() { try { await read(); } catch { ${body} } }
      `,
    });
    assert.ok(scanErrorSurfaces(root).some(({ ruleId }) => ruleId === ERROR_SURFACE_RULES.mutedCatchSideEffect), body);
  }
});

test("proves the allowlisted Office helper implementation before accepting its result", () => {
  for (const [file, name] of [
    ["office/engine/apps/docs/src/main/docs-main.ts", "docsFailure"],
    ["office/engine/apps/docs/src/main/docs-main.ts", "saveFailure"],
    ["office/engine/apps/docs/src/main/docx-package-validation.ts", "packageFailure"],
    ["office/engine/apps/sheets/src/main/xlsx-package-validation.ts", "packageFailure"],
  ]) {
    const root = fixture({
      [file]: `
        import { failed as failure } from '@genoffice/office-runtime';
        function ${name}(code) {
          const diagnostic = makeDiagnostic({ code });
          try { notify(diagnostic); } catch (error) { throw error; }
          return failure(diagnostic);
        }
        async function open() { try { await read(); } catch { return ${name}('READ_FAILED'); } }
      `,
    });
    assert.deepEqual(scanErrorSurfaces(root), [], name);
  }
});

test("rejects helper implementation drift, rebinding and wrong helper paths", () => {
  const implementations = [
    `function docsFailure() { return { status: 'success' }; }`,
    `function docsFailure() { if (ready) return failed(diagnostic); }`,
    `function docsFailure() { if (ready) return failed(diagnostic); else return null; }`,
    `function docsFailure() { const later = () => failed(diagnostic); return later(); }`,
    `function docsFailure() { try { return failed(diagnostic); } finally { return null; } }`,
    `function docsFailure(failed) { return failed(diagnostic); }`,
    `function docsFailure() { return failed(diagnostic); } docsFailure = () => null;`,
    `async function* docsFailure() { return failed(diagnostic); }`,
  ];
  for (const implementation of implementations) {
    const root = fixture({
      "office/engine/apps/docs/src/main/docs-main.ts": `
        import { failed } from '@genoffice/office-runtime';
        ${implementation}
        async function open() { try { await read(); } catch { return docsFailure(); } }
      `,
    });
    assert.ok(scanErrorSurfaces(root).some(({ ruleId }) => ruleId === ERROR_SURFACE_RULES.mutedCatchSideEffect), implementation);
  }
  const root = fixture({
    "office/engine/apps/docs/src/main/other.ts": `
      import { failed } from '@genoffice/office-runtime';
      function docsFailure() { return failed(diagnostic); }
      async function open() { try { await read(); } catch { return docsFailure(); } }
    `,
  });
  assert.deepEqual(scanErrorSurfaces(root).map(({ ruleId }) => ruleId), [ERROR_SURFACE_RULES.mutedCatchSideEffect]);
});

test("does not accept Office failure returns overridden by an enclosing finally", () => {
  const root = fixture({
    "office/engine/apps/docs/src/main/result.ts": `
      import { failed } from '@genoffice/office-runtime';
      async function open() {
        try { await read(); } catch { return failed(diagnostic); } finally { return null; }
      }
    `,
  });
  assert.deepEqual(scanErrorSurfaces(root).map(({ ruleId }) => ruleId), [ERROR_SURFACE_RULES.mutedCatchSideEffect]);
});

test("rejects empty Promise and try catches", () => {
  const root = fixture({
    "apps/desktop/src/muted.ts": `
      void userOperation().catch(() => undefined);
      async function run() { try { await anotherOperation(); } catch {} }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.emptyPromiseCatch,
      ERROR_SURFACE_RULES.emptyCatchClause,
    ],
  );
});

test("reports the underlying operation instead of Promise plumbing", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      void Promise.resolve(actions.selectMeeting("meeting-1"))
        .then(() => actions.refresh())
        .catch(() => undefined);
    `,
  });

  assert.equal(scanErrorSurfaces(root)[0]?.operation, "actions.selectMeeting");
});

test("allows an early rejection observer when the original const Promise is awaited", () => {
  const root = fixture({
    "apps/desktop/src/navigation.ts": `
      const expectNavigation = async (action) => {
        const navigation = request("tab.expectNavigation");
        navigation.catch(() => {});
        const value = await action();
        await navigation;
        return value;
      };
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("rejects early rejection observers without unconditional original Promise propagation", () => {
  const bodies = [
    // Awaiting the catch result loses the original rejection.
    `const navigation = request(); await navigation.catch(() => {});`,
    // Mutable bindings can point at a different Promise by the time of await.
    `let navigation = request(); navigation.catch(() => {}); navigation = request(); await navigation;`,
    `const navigation = request(); navigation.catch(() => {}); if (ready) await navigation;`,
    `const navigation = request(); navigation.catch(() => {}); if (ready) return; await navigation;`,
    `const navigation = request(); navigation.catch(() => {}); return; await navigation;`,
    // An uncalled function or shadowing block does not propagate this Promise.
    `const navigation = request(); navigation.catch(() => {}); const later = async () => { await navigation; };`,
    `const navigation = request(); navigation.catch(() => {}); { const navigation = request(); await navigation; }`,
    // A local catch can turn a rejected await into successful completion.
    `const navigation = request(); navigation.catch(() => {}); try { await navigation; } catch (error) { return error; }`,
    // A finally return can override the await's rejection.
    `const navigation = request(); try { navigation.catch(() => {}); await navigation; } finally { return; }`,
    // Observing a derived Promise does not handle rejection of that chain later.
    `const navigation = request(); navigation.then(action).catch(() => {}); await navigation;`,
  ];
  for (const body of bodies) {
    const root = fixture({
      "apps/desktop/src/navigation.ts": `async function run() { ${body} }`,
    });
    assert.ok(
      scanErrorSurfaces(root).some(({ ruleId }) => ruleId === ERROR_SURFACE_RULES.emptyPromiseCatch),
      body,
    );
  }
});

test("rejects generator observers whose caller can close before the await", () => {
  const root = fixture({
    "apps/desktop/src/navigation.ts": `
      async function* run() {
        const navigation = request();
        navigation.catch(() => {});
        yield 1;
        await navigation;
      }
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root).map(({ ruleId }) => ruleId), [
    ERROR_SURFACE_RULES.emptyPromiseCatch,
  ]);
});

test("rejects eager calls passed through an indirect Promise.resolve wrapper", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      const run = (operation: Promise<unknown> | unknown) => {
        void Promise.resolve(operation).catch(recordFailureHandler("integration.action"));
      };
      run(actions.save());
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root).map(({ ruleId, operation }) => ({ ruleId, operation })), [{
    ruleId: ERROR_SURFACE_RULES.eagerPromiseInvocation,
    operation: "actions.save",
  }]);
});

test("rejects generic fixed catch copy", () => {
  const root = fixture({
    "apps/desktop/src/action.tsx": `
      async function submit() {
        try { await userOperation(); }
        catch { setError("操作失败，请重试。"); }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.genericFixedCatchCopy],
  );
});

test("rejects non-empty catch blocks that only mutate fallback state", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function move() {
        let failedCount = 0;
        try { await moveThread(); }
        catch { failedCount += 1; }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("does not accept arbitrary use of the caught error or recorder-like names", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function load() {
        try { await loadPage(); }
        catch (error) {
          fakeDiagnosticReporter(error);
          analytics.recordFailure(error);
          setFailed(Boolean(error));
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("does not accept an arbitrary reporter as the only caught-error side effect", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function load() {
        try { await loadPage(); }
        catch (error) {
          fakeDiagnosticReporter(error);
          analytics.recordFailure(error);
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("does not trust a recorder imported from a lookalike module", () => {
  const root = fixture({
    "apps/desktop/src/fake/error-diagnostics.ts": `
      export const recordFailure = (_operation, _error) => undefined;
    `,
    "apps/desktop/src/action.ts": `
      import { recordFailure } from "./fake/error-diagnostics";
      async function load() {
        try { await loadPage(); }
        catch (error) {
          recordFailure("page.load", error);
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("does not trust a canonical recorder binding shadowed by a local parameter", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      import { recordFailure } from "./platform/error-diagnostics";
      async function load(recordFailure) {
        try { await loadPage(); }
        catch (error) {
          recordFailure("page.load", error);
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("requires a catch recorder to cover every continuing branch", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      import { recordFailure } from "./platform/error-diagnostics";
      async function load() {
        try { await loadPage(); }
        catch (error) {
          if (shouldRecord) recordFailure("page.load", error);
          else setFailed(true);
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("does not accept arbitrary error use in a rejected Promise status handler", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      void loadPage().catch((error) => {
        fakeErrorReporter(error);
        setFailed(Boolean(error));
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedPromiseRejection],
  );
});

test("does not accept an arbitrary reporter as the only Promise rejection side effect", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      void loadPage().catch((error) => {
        analytics.recordFailure(error);
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedPromiseRejection],
  );
});

test("rejects a muted Promise rejection branch when only its sibling rethrows", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      void loadPage().catch((error) => {
        if (fatal(error)) throw error;
        setFailed(true);
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedPromiseRejection],
  );
});

test("requires a Promise recorder to consume the current rejection", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      import { recordFailure } from "./platform/error-diagnostics";
      void loadPage().catch((error) => {
        recordFailure("page.load", new Error("fake"));
        setFailed(Boolean(error));
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedPromiseRejection],
  );
});

test("does not trust diagnostic-looking console output in catch or Promise handlers", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function load() {
        try { await loadPage(); }
        catch (error) {
          console.error("[catalyst-diagnostics] fake", error);
          setFailed(true);
        }
      }
      void savePage().catch((error) => {
        console.error("[catalyst-diagnostics] fake", error);
        setSaveFailed(true);
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("does not treat a fixed return value as failure propagation", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function load() {
        try { await loadPage(); }
        catch (error) { return false; }
      }
      async function loadWithoutBinding() {
        try { await loadOptionalPage(); }
        catch { return null; }
      }
      void savePage().then(
        (value) => value,
        (error) => { return false; },
      );
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("allows a precisely annotated expected asynchronous probe fallback", () => {
  const root = fixture({
    "apps/desktop/src/probe.ts": `
      async function probe() {
        try { return await inspectOptionalCache(); }
        catch {
          // error-policy: expected-failure optional cache absence is represented by a null probe result
          return null;
        }
      }
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("does not let expected-failure annotations bypass independent catch rules", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function load() {
        try { await loadPage(); }
        catch (error) {
          // error-policy: expected-failure this annotation must not hide a status-only failure
          setError("failed");
        }
      }
      async function update() {
        try { await updatePage(); }
        catch (error) {
          // error-policy: expected-failure this annotation must not hide LocalApiError code loss
          state.errorCode = error instanceof LocalApiError ? error.code : "request_failed";
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.genericFixedCatchCopy,
      ERROR_SURFACE_RULES.localApiCodeDegradation,
    ],
  );
});

test("does not treat await inside an uncalled nested function as an asynchronous probe", () => {
  const root = fixture({
    "apps/desktop/src/probe.ts": `
      async function probe() {
        try {
          const neverCalled = async () => await healthCheck();
          throw new Error(String(neverCalled));
        } catch {
          // error-policy: expected-failure a nested declaration is not the current probe execution
          return null;
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("rejects voided errors and string status mutation as muted failures", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      void loadPage().catch((error) => void error);
      async function save() {
        let status = "idle";
        try { await savePage(); }
        catch (error) {
          status = "failed";
          void error;
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedPromiseRejection,
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
    ],
  );
});

test("rejects qualified and locally declared recorder impostors", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      const recordFailure = (_operation, _error) => undefined;
      async function load() {
        try { await loadPage(); }
        catch (error) {
          recordFailure("page.load", error);
          setFailed(true);
        }
      }
      async function cleanup() {
        try { await clearCache(); }
        catch (error) {
          // error-policy: best-effort cache cleanup cannot change authoritative page state
          analytics.recordBestEffortFailure("page.cache.cleanup", error);
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.bestEffortWithoutRecorder,
    ],
  );
});

test("does not treat annotation text inside a string as a policy comment", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      const explanation = "// error-policy: best-effort fake string annotation";
      void persist().catch(() => undefined);
      void explanation;
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.emptyPromiseCatch],
  );
});

test("rejects eager calls in second arguments and object wrapper fields", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      const runSecond = (_context, operation) => {
        void Promise.resolve(operation).catch(recordFailureHandler("integration.action"));
      };
      const runObject = ({ operation }) => {
        void Promise.resolve(operation).catch(recordFailureHandler("integration.action"));
      };
      runSecond(context, actions.save());
      runObject({ operation: actions.remove() });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId, operation }) => ({ ruleId, operation })),
    [
      { ruleId: ERROR_SURFACE_RULES.eagerPromiseInvocation, operation: "actions.save" },
      { ruleId: ERROR_SURFACE_RULES.eagerPromiseInvocation, operation: "actions.remove" },
    ],
  );
});

test("rejects eager calls hidden in nested object wrapper fields", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      const runObject = ({ nested: { operation } }) => {
        void Promise.resolve(operation).catch(recordFailureHandler("integration.action"));
      };
      runObject({ nested: { operation: actions.save() } });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId, operation }) => ({ ruleId, operation })),
    [{ ruleId: ERROR_SURFACE_RULES.eagerPromiseInvocation, operation: "actions.save" }],
  );
});

test("rejects a muted catch branch even when a sibling branch rethrows", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      async function load() {
        try { await loadPage(); }
        catch (error) {
          if (fatal(error)) throw error;
          setFailed(true);
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("rejects rejection handlers that discard the error for fixed fallback state", () => {
  const root = fixture({
    "apps/desktop/src/action.ts": `
      void load().catch(() => setFailed(true));
      void show().then(() => setReady(true), () => setFailed(true));
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedPromiseRejection,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("allows an annotated best-effort catch with an exact recorder operation", () => {
  const root = fixture({
    "apps/desktop/src/preferences.ts": `
      import { recordBestEffortFailure } from "./platform/error-diagnostics";
      // error-policy: best-effort local preference persistence cannot change authoritative state
      void persistPreference().catch((error) => {
        recordBestEffortFailure("preferences.persist", error);
      });
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("allows a UI boundary to record only failures not owned by the Local API", () => {
  const root = fixture({
    "apps/desktop/src/account.ts": `
      import { recordUnexpectedFailure } from "./platform/error-diagnostics";
      try { await login(); }
      catch (error) {
        recordUnexpectedFailure("account.login", error);
        showAccountFailure(error);
      }
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("allows an annotated best-effort rejection handler with a static operation", () => {
  const root = fixture({
    "apps/desktop/src/preferences.ts": `
      import { recordBestEffortFailureHandler } from "./platform/error-diagnostics";
      // error-policy: best-effort local preference persistence cannot change authoritative state
      void persistPreference().catch(recordBestEffortFailureHandler("preferences.persist"));
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("rejects a best-effort annotation without a specific reason", () => {
  const root = fixture({
    "apps/desktop/src/preferences.ts": `
      import { recordBestEffortFailureHandler } from "./platform/error-diagnostics";
      // error-policy: best-effort
      void persistPreference().catch(recordBestEffortFailureHandler("preferences.persist"));
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.bestEffortMissingReason],
  );
});

test("allows an annotated best-effort null fallback handler with a static operation", () => {
  const root = fixture({
    "apps/desktop/src/prefs.ts": `
      import { recordBestEffortFailureOrNullHandler } from "./platform/error-diagnostics";
      // error-policy: best-effort optional hydration read falls back to authoritative defaults
      void readOptional().catch(recordBestEffortFailureOrNullHandler("runtime.optional-read"));
    `,
  });
  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("allows the Electron durable best-effort recorder with the same annotation contract", () => {
  const root = fixture({
    "apps/desktop/electron/browser.mjs": `
      import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";
      try { guest.setZoomFactor(1); }
      catch (error) {
        // error-policy: best-effort guest zoom cannot change browser navigation state
        recordElectronBestEffortFailure("browser.zoom", error);
      }
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("allows a terminal static fallback inside the canonical sink recorder only", () => {
  const root = fixture({
    "apps/desktop/electron/best-effort-diagnostics.mjs": `
      function fallbackDiagnosticWriter(record) {
        try { console.error(record.code); }
        catch {
          try { process.stderr.write("diagnostic_sink_failed\\n"); }
          catch { /* both static sinks are unavailable */ }
        }
      }
    `,
    "apps/desktop/electron/impostor.mjs": `
      function fallbackDiagnosticWriter(record) {
        try { console.error(record.code); }
        catch {
          try { process.stderr.write("diagnostic_sink_failed\\n"); }
          catch { /* both static sinks are unavailable */ }
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ path, ruleId }) => ({ path, ruleId })),
    [{
      path: "apps/desktop/electron/impostor.mjs",
      ruleId: ERROR_SURFACE_RULES.emptyCatchClause,
    }],
  );
});

test("does not trust nested same-name terminal recorder implementations", () => {
  const root = fixture({
    "apps/desktop/electron/error-log.mjs": `
      function outer() {
        function reportDiagnosticSinkFailure() {
          try { riskyWrite(); }
          catch (error) { state.error = "hidden"; void error; }
        }
        return reportDiagnosticSinkFailure;
      }
    `,
    "apps/desktop/src/platform/error-diagnostics.ts": `
      function outer() {
        function recordNormalizedFailure() {
          void saveDiagnostic().catch((error) => {
            setFailed(true);
            void error;
          });
        }
        return recordNormalizedFailure;
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ path: candidatePath, ruleId }) => ({
      path: candidatePath,
      ruleId,
    })),
    [
      {
        path: "apps/desktop/electron/error-log.mjs",
        ruleId: ERROR_SURFACE_RULES.mutedCatchSideEffect,
      },
      {
        path: "apps/desktop/src/platform/error-diagnostics.ts",
        ruleId: ERROR_SURFACE_RULES.mutedPromiseRejection,
      },
    ],
  );
});

test("does not exempt arbitrary work inside an exact terminal recorder function", () => {
  const root = fixture({
    "apps/desktop/electron/error-log.mjs": `
      function reportDiagnosticSinkFailure() {
        try { unrelatedOperation(); }
        catch (error) { state.error = "hidden"; void error; }
      }
    `,
    "apps/desktop/src/platform/error-diagnostics.ts": `
      function recordNormalizedFailure() {
        void saveDiagnostic().catch((error) => {
          setFailed(true);
          void error;
        });
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("requires CLI output and exit status on the same continuing path", () => {
  const root = fixture({
    "scripts/branching-cli.mjs": `
      try { await runCli(); }
      catch (error) {
        if (showOutput) console.error("operation stopped");
        else process.exitCode = 1;
        state.status = "failed";
        void error;
      }
      void runAsyncCli().catch((error) => {
        if (showOutput) process.stderr.write("operation stopped\\n");
        else process.exitCode = 1;
        state.status = "failed";
        void error;
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("accepts injected CLI error output with a safe code and nonzero return", () => {
  const root = fixture({
    "scripts/injected-cli.mjs": `
      try { await runCli(); }
      catch (error) {
        errorOutput.write(\`operation stopped: \${safeCliErrorCode(error)}\\n\`);
        return 1;
      }
    `,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("rejects injected CLI error output followed by an arbitrary nonzero expression", () => {
  const root = fixture({
    "scripts/injected-cli.mjs": `
      try { await runCli(); }
      catch (error) {
        errorOutput.write(\`operation stopped: \${safeCliErrorCode(error)}\\n\`);
        1;
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("does not treat arbitrary error use or an unexecuted closure as propagation", () => {
  const root = fixture({
    "apps/desktop/src/consume.ts": `
      try { await load(); }
      catch (error) { String(error); }
      void save().catch((error) => {
        const neverCalled = () => error;
        void neverCalled;
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("does not trust semantic-looking failure consumers without a verified binding", () => {
  const root = fixture({
    "apps/desktop/src/consume.ts": `
      try { await load(); }
      catch (error) { totallyFakeFailureConsumer(error); }
      void save().catch((error) => totallyFakeProblemConsumer(error));
      try { await loadWrapped(); }
      catch (error) { totallyFakeFailureConsumer({ cause: error }); }
      void saveWrapped().catch((error) => totallyFakeProblemConsumer([error]));
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
      ERROR_SURFACE_RULES.mutedCatchSideEffect,
      ERROR_SURFACE_RULES.mutedPromiseRejection,
    ],
  );
});

test("does not trust an injected recorder parameter outside its exact owner", () => {
  const root = fixture({
    "apps/desktop/src/features/conversation/conversation-image-loader.ts": `
      async function unrelated(recordFailure) {
        try { await risky(); }
        catch (error) {
          recordFailure("fake.owner", error);
          state.status = "failed";
        }
      }
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.mutedCatchSideEffect],
  );
});

test("rejects best-effort annotations without a recorder", () => {
  const root = fixture({
    "apps/desktop/src/preferences.ts": `
      import { recordBestEffortFailure } from "./platform/error-diagnostics";
      // error-policy: best-effort local preference persistence cannot change authoritative state
      void persistPreference().catch(() => undefined);
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [ERROR_SURFACE_RULES.bestEffortWithoutRecorder],
  );
});

test("rejects dynamic or secret-bearing recorder operation labels", () => {
  const root = fixture({
    "apps/desktop/src/preferences.ts": `
      import { recordBestEffortFailure } from "./platform/error-diagnostics";
      // error-policy: best-effort local preference persistence cannot change authoritative state
      void persistPreference().catch((error) => {
        recordBestEffortFailure("preferences.persist." + user.email, error);
      });
      // error-policy: best-effort telemetry cleanup cannot change authoritative state
      void cleanup().catch((error) => {
        recordBestEffortFailure("telemetry.Bearer secret-token", error);
      });
    `,
  });

  assert.deepEqual(
    scanErrorSurfaces(root).map(({ ruleId }) => ruleId),
    [
      ERROR_SURFACE_RULES.unsafeRecorderOperation,
      ERROR_SURFACE_RULES.unsafeRecorderOperation,
    ],
  );
});

test("excludes tests, fixtures, dependencies, and generated output", () => {
  const muted = "void userOperation().catch(() => undefined);";
  const root = fixture({
    "apps/desktop/src/action.test.ts": muted,
    "apps/desktop/src/__tests__/action.ts": muted,
    "apps/desktop/src/fixtures/action.ts": muted,
    "apps/desktop/node_modules/vendor/index.ts": muted,
    "apps/desktop/vendor/runtime/python/site-packages/dependency.js": muted,
    "apps/desktop/out/generated.mjs": muted,
    "apps/desktop/dist/generated.ts": muted,
    ".claude/worktrees/old-branch/apps/desktop/src/action.ts": muted,
  });

  assert.deepEqual(scanErrorSurfaces(root), []);
});

test("replays the complete frozen baseline candidate inventory from Git", () => {
  const auditPath = path.join(
    repositoryRoot,
    "scripts/governance/error-surfaces/error-surface-audit.json",
  );
  const audit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  const candidates = replayBaselineCandidates(repositoryRoot, audit.baselineRevision);

  // The final scanner also rejects fixed fallback returns and partial recorder ownership paths,
  // expanding the frozen baseline inventory without changing the baseline revision.
  assert.equal(candidates.length, 354);
  assert.ok(candidates.some((candidate) => (
    candidate.path === "apps/desktop/electron/local-backend-process.mjs"
  )));
  assert.ok(candidates.every((candidate) => (
    candidate.path !== "apps/desktop/electron/core-process.mjs"
    && candidate.path !== "apps/desktop/src/app/runtime/use-runtime-session.ts"
    && !candidate.path.startsWith("apps/desktop/src/core/")
  )));
  assert.ok(candidates.some((candidate) => (
    candidate.path === "apps/desktop/src/features/settings/DataMigrationSettings.tsx"
    && candidate.line === 60
    && candidate.ruleId === ERROR_SURFACE_RULES.genericFixedCatchCopy
  )));
  assert.deepEqual(
    audit.entries.map(({ path: candidatePath, line, construct, operation, ruleId, sourceSha256 }) => ({
      path: candidatePath,
      line,
      construct,
      operation,
      ruleId,
      sourceSha256,
    })),
    candidates,
  );
});

test("audit generation fails closed for an unreviewed candidate", () => {
  assert.throws(
    () => classifyReviewedCandidate({
      construct: "muted-catch-side-effect",
      line: 999,
      operation: "unknown.operation",
      path: "apps/desktop/src/unreviewed.ts",
      ruleId: ERROR_SURFACE_RULES.mutedCatchSideEffect,
    }),
    /Unreviewed error-surface candidate/u,
  );
});

test("audit generation preserves reviews across an approved path rename", () => {
  const candidate = {
    construct: "empty-catch-clause",
    line: 248,
    operation: "BrowserWindow.getAllWindows",
    path: "apps/desktop/electron/local-backend-process.mjs",
    ruleId: ERROR_SURFACE_RULES.emptyCatchClause,
  };
  const historical = {
    ...candidate,
    path: "apps/desktop/electron/core-process.mjs",
    disposition: "best-effort-diagnostic-only",
    reason: "Reviewed historical Local Backend cleanup.",
  };
  const priorEntries = new Map([[
    `${historical.path}:${historical.line}:${historical.construct}:${historical.ruleId}`,
    historical,
  ]]);

  assert.deepEqual(classifyReviewedCandidate(candidate, priorEntries), {
    disposition: historical.disposition,
    mapping: "renamed-path",
    reason: historical.reason,
  });
});

test("checked-in audit is exact and the repository has no unclassified violations", () => {
  const auditPath = path.join(
    repositoryRoot,
    "scripts/governance/error-surfaces/error-surface-audit.json",
  );
  const audit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  const auditProblems = validateErrorSurfaceAudit(repositoryRoot, audit);
  const violations = scanErrorSurfaces(repositoryRoot);

  assert.deepEqual(auditProblems, []);
  assert.deepEqual(violations, []);

  assert.match(
    validateErrorSurfaceAudit(repositoryRoot, { ...audit, entries: [] }).join("\n"),
    /exactly 354/u,
  );
  const wrongRule = structuredClone(audit);
  wrongRule.entries[0].ruleId = "CW-ERROR-999";
  assert.match(validateErrorSurfaceAudit(repositoryRoot, wrongRule).join("\n"), /ruleId/u);

  const wrongDisposition = structuredClone(audit);
  wrongDisposition.entries[0].disposition = wrongDisposition.entries[0].disposition === "user-visible"
    ? "status-visible"
    : "user-visible";
  assert.match(
    validateErrorSurfaceAudit(repositoryRoot, wrongDisposition).join("\n"),
    /digest mismatch/u,
  );

  const wrongReason = structuredClone(audit);
  const bestEffort = wrongReason.entries.find((entry) => (
    entry.disposition === "best-effort-diagnostic-only"
  ));
  assert.ok(bestEffort);
  bestEffort.reason = `${bestEffort.reason} changed`;
  assert.match(validateErrorSurfaceAudit(repositoryRoot, wrongReason).join("\n"), /digest mismatch/u);
});

test("command-line policy fails closed when the audit file is missing", () => {
  const root = fixture({ "apps/desktop/src/clean.ts": "export const clean = true;" });
  const result = spawnSync(process.execPath, [
    path.join(repositoryRoot, "scripts/governance/error-surfaces/error-surface-policy.mjs"),
    root,
  ], { encoding: "utf8" });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /audit.*missing/iu);
});
