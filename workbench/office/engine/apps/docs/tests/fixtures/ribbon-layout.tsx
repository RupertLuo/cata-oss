import { createRoot } from 'react-dom/client'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../../src/renderer/editor/extensions'
import { tableModelToPmNode } from '../../src/renderer/editor/convert'
import { Ribbon } from '../../src/renderer/components/Ribbon'
import { computeFormatState } from '../../src/renderer/components/ribbon-format-state'

const noop = () => {}
const editor = new Editor({
  element: document.createElement('div'),
  extensions: editorExtensions,
  content: { type: 'doc', content: [{ type: 'docParagraph' }] },
})
editor.commands.insertContentAt(
  0,
  tableModelToPmNode({
    rows: [[{ paras: ['A'] }, { paras: ['B'] }]],
    colWidthsPct: [50, 50],
  }),
)
let cellPosition = 0
editor.state.doc.descendants((node, pos) => {
  if (!cellPosition && node.type.name === 'docTableCell') cellPosition = pos
})
editor.commands.setTextSelection(cellPosition + 2)

createRoot(document.getElementById('root')!).render(
  <>
    <Ribbon
      editor={editor}
      formatState={computeFormatState(editor)}
      hostMode="workbench"
      hasDoc
      blocks={[]}
      onOpen={noop}
      onSave={noop}
      onSaveAs={noop}
      section={null}
      onSection={noop}
      activeSection={null}
      onInsertSectionBreak={noop}
      pageColor={null}
      onPageColor={noop}
      watermark={null}
      onWatermark={noop}
      themeFonts={null}
      onThemeFonts={noop}
      themeColors={null}
      onThemeColors={noop}
      inkTool="select"
      onInkTool={noop}
      inkPen={{ color: 'C00000', width: 2 }}
      onInkPen={noop}
      inkHighlighter={{ color: 'FFFF00', width: 10 }}
      onInkHighlighter={noop}
      inkCount={0}
      onInkClearAll={noop}
      onInsertNote={noop}
      sources={[]}
      onAddSource={noop}
      zoom={100}
      onZoom={noop}
      onZoomFit={noop}
      darkCanvas={false}
      onDarkCanvas={noop}
      header={null}
      onHeader={noop}
      onPageNumFormat={noop}
      onInsertField={noop}
      footer={null}
      onFooter={noop}
      titlePg={false}
      onTitlePg={noop}
      evenOddHf={false}
      onEvenOddHf={noop}
      showMarks={false}
      onShowMarks={noop}
      showRuler={false}
      onShowRuler={noop}
      showNav={false}
      onShowNav={noop}
      commentCount={0}
      onShowComments={noop}
      canComment={false}
      onNewComment={noop}
      trackChanges={false}
      onTrackChanges={noop}
      revisionDisplay="all"
      revisionCount={0}
      onRevisionDisplay={noop}
      onAcceptRevision={noop}
      onRejectRevision={noop}
      onGotoRevision={noop}
      isProtected={false}
      onToggleProtection={noop}
      onCompare={noop}
      filePath={null}
      viewMode="print"
      onViewMode={noop}
      readMode={false}
      onReadMode={noop}
      showGrid={false}
      onShowGrid={noop}
      splitView={false}
      onSplitView={noop}
      onPagePreview={noop}
    />
    <main data-testid="document-surface">Document surface</main>
  </>,
)
