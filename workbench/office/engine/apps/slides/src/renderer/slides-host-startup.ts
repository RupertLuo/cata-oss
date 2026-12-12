export type SlidesHostStartupState =
  | { mode: 'resolving' }
  | { mode: 'standalone' }
  | { mode: 'workbench' }
  | { mode: 'failed'; error: string }

export function slidesHostStartupAction(
  state: SlidesHostStartupState,
): 'wait' | 'standalone' | 'workbench' {
  if (state.mode === 'workbench') return 'workbench'
  if (state.mode === 'standalone') return 'standalone'
  return 'wait'
}
