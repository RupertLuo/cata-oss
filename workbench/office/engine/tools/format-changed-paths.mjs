import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

function isWithin(root, candidate) {
  const pathFromRoot = relative(root, candidate)
  return (
    pathFromRoot === '' ||
    (!isAbsolute(pathFromRoot) && pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`))
  )
}

export function filterComponentFiles(
  repositoryRoot,
  componentRoot,
  candidates,
  fileExists = existsSync,
) {
  const normalizedRepositoryRoot = resolve(repositoryRoot)
  const normalizedComponentRoot = resolve(componentRoot)
  if (!isWithin(normalizedRepositoryRoot, normalizedComponentRoot)) {
    throw new Error('format component root must be inside the Git repository root')
  }

  return candidates.filter((candidate) => {
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    const platformPath = candidate.split(/[\\/]/).join(sep)
    const absolutePath = resolve(normalizedRepositoryRoot, platformPath)
    return (
      isWithin(normalizedRepositoryRoot, absolutePath) &&
      isWithin(normalizedComponentRoot, absolutePath) &&
      fileExists(absolutePath)
    )
  })
}
