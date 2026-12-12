/**
 * File actions extracted from App.tsx: save / save-as, image & PDF
 * export, and printing. Each function takes the ActionCtx built fresh per call.
 */
import type { RenderSlide } from '@genoffice/pptx-render'
import type { ActionCtx } from './action-context'
import type { SlidesSaveOptions, SlidesSaveResult } from '../shared/ipc'
import { renderSlidesToPngBase64 } from './export-render'
import { t } from './i18n/locale'
import { showToast } from './components/toast-bus'

/**
 * If a text box/table is still being edited on ⌘S/close-save, blur first so the
 * overlay commits (blur→commitEdit), and save only after the commit lands —
 * otherwise we save pre-edit content and get a dirty-close prompt again.
 */
export async function flushActiveEdit(ctx: ActionCtx): Promise<boolean> {
  const active = document.activeElement as HTMLElement | null
  if (!ctx.editingActiveRef.current) return true
  if (!active?.isContentEditable) return false
  active.blur()
  for (let i = 0; i < 40 && ctx.editingActiveRef.current; i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  return !ctx.editingActiveRef.current
}

/**
 * The Workbench owns the final presentation bytes. Keep its save ordering in
 * one place so both an explicit save and a Main-process close-save request
 * can never serialize while a text/table overlay still holds user input.
 */
export interface WorkspaceSaveFlow {
  flushActiveEdit: () => Promise<boolean>
  flushNotes: () => Promise<void>
  saveWorkspace: () => Promise<void>
}

export async function saveWorkspaceAfterActiveEdit(
  flow: WorkspaceSaveFlow,
): Promise<boolean> {
  if (!(await flow.flushActiveEdit())) return false
  await flow.flushNotes()
  await flow.saveWorkspace()
  return true
}

interface WorkspaceCloseSaveApi {
  onCloseSaveRequest?(listener: () => void): () => void
  reportCloseSaveResult?(ok: boolean): void
}

/** Bridge Main's close-save decision to the same Workbench save flow. */
export function subscribeWorkspaceCloseSave(
  api: WorkspaceCloseSaveApi,
  saveWorkspace: () => Promise<boolean>,
): () => void {
  return (
    api.onCloseSaveRequest?.(() => {
      void saveWorkspace().then(
        (ok) => api.reportCloseSaveResult?.(ok),
        () => api.reportCloseSaveResult?.(false),
      )
    }) ?? (() => undefined)
  )
}

/**
 * After save, the main process reopens the file with all-new element ids: swap
 * the render tree, mapping selection/edit state to new ids by per-page node ordinal.
 */
export function adoptSavedSlides(ctx: ActionCtx, next: RenderSlide[]): void {
  const remap = (id: string) => {
    const i = ctx.slides[ctx.current]?.nodes.findIndex((n) => n.sourceId === id) ?? -1
    return next[ctx.current]?.nodes[i]?.sourceId ?? null
  }
  ctx.setSelectedIds((ids) => ids.map(remap).filter((x): x is string => x !== null))
  ctx.setEnteredGroupId(null) // Group children ids can't be mapped by top-level ordinal; exit in-group editing after save
  ctx.setEditing((e) => (e && remap(e.sourceId) ? { sourceId: remap(e.sourceId)! } : e))
  ctx.setEditingCell((c) => (c && remap(c.sourceId) ? { ...c, sourceId: remap(c.sourceId)! } : c))
  ctx.setSlides(next)
}

export function applySlidesSaveResult(
  ctx: ActionCtx,
  result: SlidesSaveResult,
  mode: 'save' | 'save-as',
  quiet = false,
): boolean {
  switch (result.status) {
    case 'canceled':
      return false
    case 'failed': {
      const failed = t('appStatusSaveFailed', { error: result.error.message })
      ctx.setStatus(failed)
      if (!quiet) showToast(failed, 'error')
      return false
    }
    case 'success': {
      adoptSavedSlides(ctx, result.value.slides)
      ctx.setPath(result.value.filePath)
      ctx.setDirty(false)
      ctx.setReadOnly(false)
      const name = result.value.filePath.split(/[\\/]/).pop() ?? ''
      const saved = t(mode === 'save' ? 'appStatusSaved' : 'appStatusSavedAs', { name })
      ctx.setStatus(saved)
      if (!quiet) showToast(saved)
      return true
    }
  }
}

export async function save(
  ctx: ActionCtx,
  quiet = false,
  options?: SlidesSaveOptions,
): Promise<boolean> {
  if (!(await flushActiveEdit(ctx))) return false
  await ctx.flushNotes()
  const r = await window.slidesApi.save(options)
  return applySlidesSaveResult(ctx, r, 'save', quiet)
}

export async function saveAs(ctx: ActionCtx): Promise<void> {
  if (!(await flushActiveEdit(ctx))) return
  await ctx.flushNotes()
  const name = ctx.path?.split('/').pop() ?? 'presentation.pptx'
  const r = await window.slidesApi.saveAs(name)
  applySlidesSaveResult(ctx, r, 'save-as')
}

/** Export base name: file name without the .pptx extension */
export function exportBaseName(ctx: ActionCtx): string {
  return (ctx.path?.split('/').pop() ?? t('appUntitledPresentation')).replace(/\.pptx$/i, '')
}

/** Export as images: each page (skipping hidden ones) rendered offscreen to 2x PNG, written to disk by the main process */
export async function exportImages(ctx: ActionCtx): Promise<void> {
  const visible = ctx.slides.filter((s) => !s.hidden)
  if (visible.length === 0) {
    ctx.setStatus(t('appExportNoSlides'))
    return
  }
  const dir = await window.slidesApi.pickExportDir()
  if (!dir) return
  ctx.setStatus(t('appExportImagesProgress', { count: visible.length }))
  try {
    const pngs = await renderSlidesToPngBase64(visible, ctx.images)
    const r = await window.slidesApi.exportImages({
      dir,
      baseName: exportBaseName(ctx),
      pngsBase64: pngs,
    })
    ctx.setStatus(
      r.ok
        ? t('appExportImagesDone', { count: r.paths?.length ?? 0, dir })
        : t('appExportImagesFailed', { error: r.error ?? t('appUnknownError') }),
    )
  } catch (err) {
    ctx.setStatus(t('appExportImagesFailed', { error: String(err) }))
  }
}

/** Export as PDF: each page (skipping hidden ones) rendered offscreen to 2x PNG; main process printToPDF in a hidden window */
export async function exportPdf(ctx: ActionCtx): Promise<void> {
  const visible = ctx.slides.filter((s) => !s.hidden)
  if (visible.length === 0) {
    ctx.setStatus(t('appExportNoSlides'))
    return
  }
  const target = await window.slidesApi.pickExportPdfPath(`${exportBaseName(ctx)}.pdf`)
  if (!target) return
  ctx.setStatus(t('appExportPdfProgress'))
  try {
    const pngs = await renderSlidesToPngBase64(visible, ctx.images)
    const r = await window.slidesApi.exportPdf({
      filePath: target,
      pngsBase64: pngs,
      widthPx: visible[0].widthPx,
      heightPx: visible[0].heightPx,
    })
    ctx.setStatus(
      r.ok
        ? t('appExportPdfDone', { path: r.path ?? '' })
        : t('appExportPdfFailed', { error: r.error ?? t('appUnknownError') }),
    )
  } catch (err) {
    ctx.setStatus(t('appExportPdfFailed', { error: String(err) }))
  }
}

/** Print: after picking a layout (full page/handout/notes), reuse the PDF offscreen rendering pipeline through the system print dialog */
export async function printSlides(
  ctx: ActionCtx,
  layout: 'full' | 'handout2' | 'handout3' | 'handout6' | 'notes',
): Promise<void> {
  const visible = ctx.slides.filter((s) => !s.hidden)
  if (visible.length === 0) {
    ctx.setStatus(t('appExportNoSlides'))
    return
  }
  ctx.setStatus(t('appPrintProgress'))
  try {
    const pngs = await renderSlidesToPngBase64(visible, ctx.images)
    // The notes layout must take notes text by visible page (hidden pages filtered; indexes must map back to original pages)
    const notes =
      layout === 'notes'
        ? await Promise.all(
            ctx.slides.flatMap((sl, i) => (sl.hidden ? [] : [window.slidesApi.getNotes(i)])),
          )
        : undefined
    const r = await window.slidesApi.printSlides({
      pngsBase64: pngs,
      widthPx: visible[0].widthPx,
      heightPx: visible[0].heightPx,
      layout,
      ...(notes ? { notes } : {}),
    })
    ctx.setStatus(r.ok ? '' : t('appPrintFailed', { error: r.error ?? t('appUnknownError') }))
  } catch (err) {
    ctx.setStatus(t('appPrintFailed', { error: String(err) }))
  }
}
