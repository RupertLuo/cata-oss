import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Returns the first currently unused sibling name without creating or reserving
 * it. Callers must use a create-only write when collision safety matters.
 */
export function uniquePathCandidateIn(directory: string, fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  const extension = dot > 0 ? fileName.slice(dot) : ''
  let candidate = join(directory, fileName)
  for (let suffix = 2; existsSync(candidate); suffix += 1) {
    candidate = join(directory, `${base}-${suffix}${extension}`)
  }
  return candidate
}
