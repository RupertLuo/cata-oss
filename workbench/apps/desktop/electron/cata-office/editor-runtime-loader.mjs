import { pathToFileURL } from "node:url";

export async function loadCataOfficeEditors(layout) {
  const [docs, sheets, slides] = await Promise.all([
    import(pathToFileURL(layout.document.main).href),
    import(pathToFileURL(layout.spreadsheet.main).href),
    import(pathToFileURL(layout.presentation.main).href),
  ]);
  docs.configureDocsRuntime({
    preloadPath: layout.document.preload,
    rendererFile: layout.document.renderer,
  });
  docs.registerProjectIpc();
  docs.registerDocsIpc();
  sheets.configureSheetsRuntime({
    preloadPath: layout.spreadsheet.preload,
    rendererFile: layout.spreadsheet.renderer,
    sidecarPath: layout.spreadsheet.sidecar,
  });
  slides.configureSlidesRuntime({
    preloadPath: layout.presentation.preload,
    rendererFilePath: layout.presentation.renderer,
  });
  const closeRequest = Object.freeze({
    document: docs.requestDocsClose,
    spreadsheet: sheets.requestSheetsClose,
    presentation: slides.requestSlidesClose,
  });
  for (const [kind, request] of Object.entries(closeRequest)) {
    if (typeof request !== "function")
      throw new Error(`Cata Office close guard is unavailable for ${kind}.`);
  }
  return Object.freeze({
    factories: Object.freeze({
      document: (options) => docs.createDocsView(undefined, options),
      spreadsheet: (options) => sheets.createSheetsView(options),
      presentation: (options) => slides.createSlidesView(undefined, options),
    }),
    requestClose: (kind, contents, parent) => {
      const request = closeRequest[kind];
      return request(contents, parent);
    },
  });
}
