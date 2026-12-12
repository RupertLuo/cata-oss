import {
  commitSaved,
  openPptx,
  parseTheme,
  savePptx,
  type OpenedPptx,
} from '@genoffice/pptx-engine'
import type { RenderSlide } from '@genoffice/pptx-render'

import type { OpenResult } from '../shared/ipc'
import type { Session } from './session-state'
import { openValidatedPptx } from './pptx-package-validation'

/** Create a verified save candidate without receiving the user-visible file path. */
export async function serializeSlidesWorkspace(session: Session): Promise<Uint8Array> {
  return new Uint8Array(await savePptx(session.opened))
}

/**
 * Replace the local editing model from the Host-owned workspace package. This
 * is an initial load, not a remote Agent revision: it stays clean and local.
 */
export async function loadSlidesWorkspace(
  session: Session,
  bytes: Uint8Array,
  buildSlides: (opened: OpenedPptx, fitWidthPx: number) => RenderSlide[],
): Promise<OpenResult> {
  const candidate = await openValidatedPptx(new Uint8Array(bytes), 'workspace.pptx', openPptx)
  if (candidate.status !== 'success') {
    const detail = candidate.status === 'failed' ? candidate.error.message : 'open was cancelled'
    throw new Error(`workspace presentation package is invalid: ${detail}`)
  }

  const opened = candidate.value
  session.opened = opened
  session.path = ''
  session.sourceSha256 = undefined
  session.undoStack = []
  session.redoStack = []
  session.metaDirty = false
  session.htmlPages = null
  session.transformPreview = false
  session.masterEdit = null

  return {
    // The outer Workbench host owns the canonical file path; it must never
    // cross into the embedded editor process.
    path: '',
    readOnly: session.readOnly === true,
    dirty: false,
    recovered: false,
    slides: buildSlides(opened, session.fitWidthPx),
    size: { cx: opened.deck.size.cx, cy: opened.deck.size.cy },
    defaultFont: deckDefaultFont(opened),
  }
}

/** Mark only a Host-confirmed candidate clean; failed writes remain retryable. */
export function confirmSlidesWorkspaceSave(session: Session): void {
  commitSaved(session.opened)
  session.undoStack = []
  session.redoStack = []
  session.metaDirty = false
}

function deckDefaultFont(opened: OpenedPptx): string | undefined {
  try {
    const slidePath = opened.archive.readPresentation().slidePaths[0]
    if (!slidePath) return undefined
    const themePath = opened.archive.resolveSlideChain(slidePath).themePath
    const xml = themePath ? opened.archive.readText(themePath) : undefined
    return xml ? parseTheme(xml).minorFont : undefined
  } catch {
    return undefined
  }
}
