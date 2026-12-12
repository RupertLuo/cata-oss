import type { Props } from '../../src/renderer/components/ribbon-shared'

const noop = () => {}

/**
 * The desktop ribbon itself has a deliberately broad callback contract. The
 * compact Workbench surface only reads this stable subset; the proxy keeps the
 * test focused on chrome behaviour without turning it into a duplicate of the
 * presentation editor's action tests.
 */
export function workbenchProps(overrides: Partial<Props> = {}): Props {
  const values: Record<string | symbol, unknown> = {
    hostMode: 'workbench',
    hasDoc: true,
    dirty: true,
    editing: true,
    autoSave: false,
    zoom: 1,
    showThumbs: true,
    layouts: null,
    formatOpen: false,
    hasSelection: false,
    hasTextSelection: false,
    canPaste: false,
    hasBrushFormat: false,
    brushMode: null,
    curBulletChar: null,
    curFontFamily: null,
    curFontSizePt: null,
    curFontSizeMixed: false,
    animByParagraph: false,
    slideSizeKey: '16:9',
    transition: 'none',
    selectedAnimEffect: null,
    timingAnim: null,
    animPaneOpen: false,
    animCount: 0,
    currentHidden: false,
    inkTool: 'select',
    inkPen: { color: 'C00000', width: 2 },
    inkHighlighter: { color: 'FFFF00', width: 10 },
    inkCount: 0,
    viewMode: 'normal',
    showRuler: false,
    showGrid: false,
    showGuides: false,
    showNotes: false,
    commentsOpen: false,
    commentCount: 2,
    slideCount: 1,
    currentSlide: 0,
    recording: false,
    contextElementType: null,
    contextChartStyle: null,
    chartColorSchemes: null,
    contextPictureCanCutout: false,
    tableStyleFlags: null,
    tableActiveCell: null,
    canDistribute: false,
    ...overrides,
  }
  return new Proxy(values, {
    get(target, key) {
      return key in target ? target[key] : noop
    },
  }) as unknown as Props
}
