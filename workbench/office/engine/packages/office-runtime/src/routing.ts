import type { OfficeKind } from './types'

const KIND_BY_EXTENSION: Readonly<Record<string, OfficeKind>> = {
  '.docx': 'document',
  '.xlsx': 'spreadsheet',
  '.pptx': 'presentation',
}

export function extensionKind(filePath: string): OfficeKind | undefined {
  const leaf = filePath.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const dot = leaf.lastIndexOf('.')
  return KIND_BY_EXTENSION[dot >= 0 ? leaf.slice(dot).toLowerCase() : '']
}

export function redactUserHome(value: string, userHome: string): string {
  const normalized = userHome.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) return value
  const escaped = normalized
    .split('/')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\\\/]')
  return value.replace(new RegExp(`${escaped}(?=$|[\\\\/])`, 'gi'), '%USER_HOME%')
}
