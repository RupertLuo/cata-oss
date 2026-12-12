export interface SaveRevisionRef {
  current: number
  suspended?: boolean
}

export type SaveMutationChannel =
  | 'body'
  | 'comments'
  | 'header-footer'
  | 'theme'
  | 'ink'
  | 'section'
  | 'page'
  | 'numbering-style'
  | 'notes-sources'
  | 'protection'

export function beginSaveRevision(revision: SaveRevisionRef): number {
  return revision.current
}

export function bumpSaveRevision(revision: SaveRevisionRef, _channel: SaveMutationChannel): void {
  if (revision.suspended === true) return
  revision.current += 1
}

export function hasSaveRevisionAdvanced(revision: SaveRevisionRef, startedAt: number): boolean {
  return revision.current !== startedAt
}

export function revisionedMutation<Args extends unknown[]>(
  revision: SaveRevisionRef,
  channel: SaveMutationChannel,
  mutate: (...args: Args) => void,
): (...args: Args) => void {
  return (...args) => {
    bumpSaveRevision(revision, channel)
    mutate(...args)
  }
}
