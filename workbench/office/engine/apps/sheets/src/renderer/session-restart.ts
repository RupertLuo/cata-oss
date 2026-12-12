import type { EditJournal } from './edit-journal'
import type { WorkbookFile } from '../shared/desktop-api'

export interface RestartableRendererState {
  readonly file: WorkbookFile
  readonly editJournal: EditJournal
  readonly pendingReload: boolean
  readonly restartState: 'ready' | 'restarting' | 'failed'
  readonly generation?: number
}

export async function applyRendererSessionRestart<TState extends RestartableRendererState>(input: {
  readonly state: TState
  readonly payload: { readonly previousSessionId: string; readonly file: WorkbookFile }
  readonly seen: Set<string>
  readonly setEditable: (editable: boolean) => void
  readonly hydrate: (
    file: WorkbookFile,
    journal: EditJournal,
  ) => Promise<{ commit(): void; rollback(): void; readonly state?: TState }>
}): Promise<
  | { readonly status: 'installed'; readonly state: TState }
  | { readonly status: 'ignored'; readonly state: TState }
  | { readonly status: 'failed'; readonly state: TState }
> {
  if (
    input.seen.has(input.payload.previousSessionId) ||
    input.state.file.sessionId !== input.payload.previousSessionId
  ) {
    return { status: 'ignored', state: input.state }
  }
  input.setEditable(false)
  let hydration: { commit(): void; rollback(): void; readonly state?: TState } | undefined
  try {
    hydration = await input.hydrate(input.payload.file, input.state.editJournal)
    hydration.commit()
  } catch {
    try {
      hydration?.rollback()
    } catch {
      // The last safe renderer state and journal remain authoritative.
    }
    return {
      status: 'failed',
      state: { ...input.state, restartState: 'failed' } as TState,
    }
  }
  input.seen.add(input.payload.previousSessionId)
  const state = {
    ...(hydration.state ?? input.state),
    file: input.payload.file,
    restartState: 'ready',
    ...(input.state.generation === undefined ? {} : { generation: input.state.generation + 1 }),
  } as TState
  input.setEditable(!state.pendingReload && !state.file.readOnly)
  return { status: 'installed', state }
}

export function markRendererSessionRestartFailed<TState extends RestartableRendererState>(
  state: TState,
  previousSessionId: string,
  setEditable: (editable: boolean) => void,
): TState {
  if (state.file.sessionId !== previousSessionId) return state
  setEditable(false)
  return { ...state, restartState: 'failed' } as TState
}
