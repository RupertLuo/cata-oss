// Boundary: optional post-ready editor acquisition, bounded by its Host generation.
export function createCataOfficeEditorInitialization({
  currentResources,
  createHost,
  recordElectronBestEffortFailure,
  timeoutMs = 30_000,
}) {
  let cataOfficeEditorHost = null;
  let cataOfficeInitialization = null;
  function begin() {
    if (cataOfficeEditorHost) return Promise.resolve(cataOfficeEditorHost);
    const resources = currentResources();
    if (!resources || !resources.accepting()) return Promise.resolve(null);
    if (cataOfficeInitialization?.resources === resources) {
      return cataOfficeInitialization.promise;
    }

    const state = { expired: false, promise: null, resources };
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        state.expired = true;
        recordElectronBestEffortFailure(
          "cata-office.editor.start-timeout",
          new Error("Cata Office post-ready initialization timed out."),
        );
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
    });
    const initialization = (async () => {
      let editorHost = null;
      try {
        editorHost = await createHost();
        if (
          state.expired ||
          currentResources() !== resources ||
          !resources.accepting()
        ) {
          await editorHost.closeAll({ force: true });
          return null;
        }
        cataOfficeEditorHost = editorHost;
        resources.register("cataOfficeEditor", async () => {
          await editorHost.closeAll({ force: true });
          if (cataOfficeEditorHost === editorHost) cataOfficeEditorHost = null;
          if (cataOfficeInitialization === state)
            cataOfficeInitialization = null;
        });
        return editorHost;
      } catch (error) {
        // error-policy: the embedded editor is optional; the Workbench shell remains usable when
        // an editor asset fails verification or its bounded post-ready initialization expires.
        recordElectronBestEffortFailure("cata-office.editor.start", error);
        await editorHost?.closeAll({ force: true });
        if (cataOfficeEditorHost === editorHost) cataOfficeEditorHost = null;
        return null;
      }
    })();
    state.promise = Promise.race([initialization, timeout]).finally(() =>
      clearTimeout(timer),
    );
    cataOfficeInitialization = state;
    return state.promise;
  }

  return { begin, current: () => cataOfficeEditorHost };
}
