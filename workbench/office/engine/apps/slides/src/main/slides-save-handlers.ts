import {
  success,
  type OfficeDiagnostic,
  type OfficeDiagnosticCode,
  type OfficeResult,
} from '@genoffice/office-runtime'
import type { ValidatedReplaceOptions, ValidatedReplaceOutcome } from '@genoffice/electron-utils'
import { createHash } from 'node:crypto'
import type { OpenedPptx } from '@genoffice/pptx-engine'
import type { RenderSlide } from '@genoffice/pptx-render'

import { parseSlidesSaveOptions, type SlidesSaveResult } from '../shared/ipc'
import {
  canceledSlidesSave,
  failedSlidesSave,
  invalidSlidesSaveOptions,
  missingSlidesSession,
} from './slides-diagnostics'
import { PackageValidationError } from './pptx-package-validation'

export interface SlidesSaveSession {
  path: string
  readOnly?: boolean
  sourceSha256?: string
  opened: OpenedPptx
  fitWidthPx: number
  undoStack: unknown[]
  redoStack: unknown[]
  metaDirty?: boolean
}

export interface SlidesSaveEffectContext {
  webContentsId: number
  operation: 'save' | 'save-as'
  session: SlidesSaveSession
  targetPath: string
  pathChanged: boolean
}

export interface SlidesSaveHandlerDependencies {
  getSession(webContentsId: number): SlidesSaveSession | undefined
  createUntitledTarget(): string | Promise<string>
  chooseSaveAsTarget(defaultName: string): Promise<{ canceled: boolean; filePath?: string }>
  replaceTarget(
    options: ValidatedReplaceOptions<void>,
  ): Promise<OfficeResult<ValidatedReplaceOutcome<void>>>
  generatePptx(session: SlidesSaveSession, tempPath: string): Promise<void>
  readBytes(filePath: string): Promise<Uint8Array>
  validatePackage(bytes: Uint8Array): Promise<OfficeResult<void>>
  openPptx(bytes: Uint8Array): Promise<OpenedPptx>
  buildSlides(opened: OpenedPptx, fitWidthPx: number): RenderSlide[]
  nonCriticalEffects: ReadonlyArray<(context: SlidesSaveEffectContext) => void | Promise<void>>
  publishDiagnostic?(webContentsId: number, diagnostic: OfficeDiagnostic): void | Promise<void>
  reportNonCriticalError?(error: unknown): void | Promise<void>
}

export interface SlidesSaveHandlers {
  save(webContentsId: number, options?: unknown): Promise<SlidesSaveResult>
  saveAs(webContentsId: number, defaultName: string): Promise<SlidesSaveResult>
}

export function createSlidesSaveHandlers(
  dependencies: SlidesSaveHandlerDependencies,
): SlidesSaveHandlers {
  const reportNonCriticalError = async (error: unknown): Promise<void> => {
    try {
      await dependencies.reportNonCriticalError?.(error)
    } catch {
      // Diagnostics must never turn a completed save or a structured failure into a rejection.
    }
  }

  const publishFailure = async (
    webContentsId: number,
    result: SlidesSaveResult,
  ): Promise<SlidesSaveResult> => {
    if (result.status !== 'failed') return result
    try {
      await dependencies.publishDiagnostic?.(webContentsId, result.error)
    } catch (error) {
      await reportNonCriticalError(error)
    }
    return result
  }

  const runNonCriticalEffects = async (context: SlidesSaveEffectContext): Promise<void> => {
    let effects: SlidesSaveHandlerDependencies['nonCriticalEffects']
    try {
      effects = dependencies.nonCriticalEffects
    } catch (error) {
      await reportNonCriticalError(error)
      return
    }
    for (const effect of effects) {
      try {
        await effect(context)
      } catch (error) {
        await reportNonCriticalError(error)
      }
    }
  }

  const performSave = async (
    webContentsId: number,
    operation: 'save' | 'save-as',
    defaultName?: string,
    overwriteExternal?: boolean,
  ): Promise<SlidesSaveResult> => {
    let session: SlidesSaveSession | undefined
    let targetPath: string | undefined

    try {
      session = dependencies.getSession(webContentsId)
      if (!session) return publishFailure(webContentsId, missingSlidesSession(operation))

      if (operation === 'save-as') {
        const selection = await dependencies.chooseSaveAsTarget(defaultName ?? '')
        if (selection.canceled || !selection.filePath) return canceledSlidesSave()
        targetPath = selection.filePath
      } else {
        targetPath = session.path || (await dependencies.createUntitledTarget())
      }

      const pathChanged = targetPath !== session.path
      let validationCauseCode: OfficeDiagnosticCode | undefined
      const replaceResult = await dependencies.replaceTarget({
        targetPath,
        module: 'slides',
        operation,
        ...(targetPath === session.path && session.sourceSha256 !== undefined
          ? { expectedSourceSha256: session.sourceSha256 }
          : {}),
        overwriteExternal: overwriteExternal === true,
        generate: (tempPath) => dependencies.generatePptx(session!, tempPath),
        validate: async (tempPath) => {
          const candidateBytes = await dependencies.readBytes(tempPath)
          const packageResult = await dependencies.validatePackage(candidateBytes)
          if (packageResult.status === 'failed') {
            validationCauseCode = packageResult.error.code
            throw new PackageValidationError(packageResult.error)
          }
          await dependencies.openPptx(candidateBytes)
        },
      })

      if (replaceResult.status !== 'success') {
        if (
          replaceResult.status === 'failed' &&
          replaceResult.error.code === 'SAVE_VERIFY_FAILED' &&
          validationCauseCode !== undefined
        ) {
          return publishFailure(webContentsId, {
            status: 'failed',
            error: {
              ...replaceResult.error,
              context: {
                ...replaceResult.error.context,
                causeCode: validationCauseCode,
              },
            },
          })
        }
        return publishFailure(webContentsId, replaceResult)
      }

      let targetBytes: Uint8Array | undefined
      let reopened: OpenedPptx
      let slides: RenderSlide[]
      try {
        targetBytes = await dependencies.readBytes(targetPath)
        reopened = await dependencies.openPptx(targetBytes)
        slides = dependencies.buildSlides(reopened, session.fitWidthPx)
      } catch (error) {
        // The target is already replaced. Advancing its identity for an in-place
        // save prevents the next retry from conflicting with our own write while
        // the edited in-memory model remains untouched and dirty.
        if (targetBytes !== undefined && targetPath === session.path) {
          session.sourceSha256 = sha256(targetBytes)
        }
        return publishFailure(
          webContentsId,
          failedSlidesSave(error, { operation, stage: 'reload', filePath: targetPath }),
        )
      }

      // Install the fully reopened state only after replace, read, parse and
      // render-tree rebuild all succeed.
      session.opened = reopened
      session.path = targetPath
      session.sourceSha256 = sha256(targetBytes)
      session.undoStack = []
      session.redoStack = []
      session.metaDirty = false
      session.readOnly = false

      await runNonCriticalEffects({
        webContentsId,
        operation,
        session,
        targetPath,
        pathChanged,
      })
      return success({ filePath: targetPath, targetChanged: true, slides })
    } catch (error) {
      return publishFailure(
        webContentsId,
        failedSlidesSave(error, {
          operation,
          stage: 'serialize',
          ...(targetPath !== undefined
            ? { filePath: targetPath }
            : session?.path
              ? { filePath: session.path }
              : {}),
        }),
      )
    }
  }

  return {
    save: async (webContentsId, options) => {
      let parsedOptions
      try {
        parsedOptions = parseSlidesSaveOptions(options)
      } catch {
        return publishFailure(webContentsId, invalidSlidesSaveOptions())
      }
      return performSave(webContentsId, 'save', undefined, parsedOptions.overwriteExternal)
    },
    saveAs: (webContentsId, defaultName) => performSave(webContentsId, 'save-as', defaultName),
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
