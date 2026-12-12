export interface RendererCloseStateInput {
  hasDocument: boolean
  compositeDirty: boolean
  autoSave: boolean
  filePath?: string | null
  recovered: boolean
}

export interface RendererCloseState {
  dirty: boolean
  autoSave: boolean
  filePath: string | null
  preserveRecovery: boolean
}

export function buildRendererCloseState(input: RendererCloseStateInput): RendererCloseState {
  return {
    dirty: input.hasDocument && input.compositeDirty,
    autoSave: input.autoSave && !!input.filePath,
    filePath: input.filePath ?? null,
    preserveRecovery: input.hasDocument && input.recovered,
  }
}

export function shouldClearRecoveryOnDiscard(state: {
  preserveRecovery: boolean
}): boolean {
  return !state.preserveRecovery
}
