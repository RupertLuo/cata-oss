import {
  isDocumentPageRenderMode,
  startDocumentPageRendererProcess,
} from './document-page-renderer-entry'

if (isDocumentPageRenderMode(process.argv)) {
  startDocumentPageRendererProcess()
} else {
  void import('./docs-main').then(({ startDocsStandalone }) => startDocsStandalone())
}
