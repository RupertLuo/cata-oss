import type { OfficeKind } from './types'

export const EMBEDDED_WORKSPACE_CONNECTION_CHANNEL = 'cata-office:workspace'
export const EMBEDDED_WORKSPACE_LOAD_CHANNEL = 'cata-office:workspace-load'
export const EMBEDDED_WORKSPACE_ANCHOR_CHANNEL = 'cata-office:anchor'
export type EmbeddedWorkspaceAnchor = { sheet?: string; row?: number; column?: number; page?: number; quote?: string } | null

export const EMBEDDED_WORKSPACE_SAVE_CHANNEL = 'cata-office:workspace-save'

/** A local, sender-bound Main-process session descriptor. It is not a network connection. */
export interface EmbeddedWorkspaceConnection {
  /** Safe basename for editor chrome; it is never a filesystem path. */
  displayName: string
  sessionId: string
  kind: OfficeKind
  revision: number
  /** Main-owned restriction; an editor cannot upgrade this session to writable. */
  readOnly?: true
  anchor?: EmbeddedWorkspaceAnchor
}

export interface EmbeddedWorkspaceLoad extends EmbeddedWorkspaceConnection {
  bytes: Uint8Array
}

export interface EmbeddedWorkspaceSaveRequest {
  expectedRevision: number
  bytes: Uint8Array
}

export interface EmbeddedWorkspaceSaveResult {
  revision: number
  digest: string
}

export interface EmbeddedWorkspaceApi {
  onAnchorChanged(listener: (anchor: EmbeddedWorkspaceAnchor) => void): () => void
  connection(): Promise<EmbeddedWorkspaceConnection | null>
  load(): Promise<EmbeddedWorkspaceLoad>
  save(request: EmbeddedWorkspaceSaveRequest): Promise<EmbeddedWorkspaceSaveResult>
}

export type OfficeWorkspaceMode =
  | { mode: 'standalone' }
  | { mode: 'workbench'; connection: EmbeddedWorkspaceConnection }

export function createEmbeddedWorkspaceApi(bridge: {
  on?(channel: typeof EMBEDDED_WORKSPACE_ANCHOR_CHANNEL, listener: (event: unknown, anchor: unknown) => void): unknown
  removeListener?(channel: typeof EMBEDDED_WORKSPACE_ANCHOR_CHANNEL, listener: (event: unknown, anchor: unknown) => void): unknown
  invoke(channel: typeof EMBEDDED_WORKSPACE_CONNECTION_CHANNEL): Promise<unknown>
  invoke(channel: typeof EMBEDDED_WORKSPACE_LOAD_CHANNEL): Promise<unknown>
  invoke(
    channel: typeof EMBEDDED_WORKSPACE_SAVE_CHANNEL,
    request: EmbeddedWorkspaceSaveRequest,
  ): Promise<unknown>
}): EmbeddedWorkspaceApi {
  return {
    onAnchorChanged(listener) {
      const handler = (_event: unknown, anchor: unknown) => {
        listener(normalizeView({ readOnly: true, anchor }).anchor ?? null)
      }
      bridge.on?.(EMBEDDED_WORKSPACE_ANCHOR_CHANNEL, handler)
      return () => { bridge.removeListener?.(EMBEDDED_WORKSPACE_ANCHOR_CHANNEL, handler) }
    },
    connection: async () => {
      const value = await bridge.invoke(EMBEDDED_WORKSPACE_CONNECTION_CHANNEL)
      return value === null ? null : normalizeEmbeddedWorkspaceConnection(value)
    },
    load: async () => normalizeEmbeddedWorkspaceLoad(await bridge.invoke(EMBEDDED_WORKSPACE_LOAD_CHANNEL)),
    save: async (request) => {
      const normalized = normalizeEmbeddedWorkspaceSaveRequest(request)
      return normalizeEmbeddedWorkspaceSaveResult(
        await bridge.invoke(EMBEDDED_WORKSPACE_SAVE_CHANNEL, normalized),
      )
    },
  }
}

export async function resolveOfficeWorkspaceMode(
  api: EmbeddedWorkspaceApi,
  expectedKind: OfficeKind,
  options: { requireWorkbench?: boolean } = {},
): Promise<OfficeWorkspaceMode> {
  const connection = await api.connection()
  if (connection === null) {
    if (options.requireWorkbench === true) {
      throw new Error('Workbench editor workspace is unavailable')
    }
    return { mode: 'standalone' }
  }
  if (connection.kind !== expectedKind) {
    throw new Error(
      `embedded editor workspace kind ${connection.kind} does not match ${expectedKind}`,
    )
  }
  return { mode: 'workbench', connection }
}

export function normalizeEmbeddedWorkspaceConnection(value: unknown): EmbeddedWorkspaceConnection {
  const input = exactRecord(
    value,
    ['displayName', 'sessionId', 'kind', 'revision', ...viewFields(value)],
    'embedded editor workspace',
  )
  return {
    ...normalizeView(input),
    displayName: embeddedDisplayName(input.displayName),
    sessionId: nonemptyString(input.sessionId, 'embedded editor workspace session ID'),
    kind: normalizeOfficeKind(input.kind),
    revision: nonnegativeRevision(input.revision, 'embedded editor workspace revision'),
  }
}

export function normalizeEmbeddedWorkspaceLoad(value: unknown): EmbeddedWorkspaceLoad {
  const input = exactRecord(
    value,
    ['displayName', 'sessionId', 'kind', 'revision', 'bytes', ...viewFields(value)],
    'embedded editor workspace load',
  )
  return {
    ...normalizeView(input),
    displayName: embeddedDisplayName(input.displayName),
    sessionId: nonemptyString(input.sessionId, 'embedded editor workspace session ID'),
    kind: normalizeOfficeKind(input.kind),
    revision: nonnegativeRevision(input.revision, 'embedded editor workspace revision'),
    bytes: cloneBytes(input.bytes, 'embedded editor workspace bytes'),
  }
}

export function normalizeEmbeddedWorkspaceSaveRequest(
  value: unknown,
): EmbeddedWorkspaceSaveRequest {
  const input = exactRecord(
    value,
    ['expectedRevision', 'bytes'],
    'embedded editor workspace save request',
  )
  return {
    expectedRevision: nonnegativeRevision(
      input.expectedRevision,
      'embedded editor workspace expected revision',
    ),
    bytes: cloneBytes(input.bytes, 'embedded editor workspace save bytes'),
  }
}

export function normalizeEmbeddedWorkspaceSaveResult(
  value: unknown,
): EmbeddedWorkspaceSaveResult {
  const input = exactRecord(
    value,
    ['revision', 'digest'],
    'embedded editor workspace save result',
  )
  return {
    revision: nonnegativeRevision(input.revision, 'embedded editor workspace revision'),
    digest: nonemptyString(input.digest, 'embedded editor workspace digest'),
  }
}

function exactRecord(
  value: unknown,
  expected: readonly string[],
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  const keys = Reflect.ownKeys(value)
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    keys.length !== expected.length ||
    keys.some((key) => typeof key !== 'string') ||
    expected.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new TypeError(`${label} has invalid fields`)
  }
  return value as Record<string, unknown>
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

function embeddedDisplayName(value: unknown): string {
  const displayName = nonemptyString(value, 'embedded editor workspace display name')
  if (displayName.includes('\0') || /[\\/]/.test(displayName)) {
    throw new TypeError('embedded editor workspace display name must be a basename')
  }
  return displayName
}

function nonnegativeRevision(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new TypeError(`${label} must be a nonnegative safe integer`)
  }
  return value
}

function normalizeOfficeKind(value: unknown): OfficeKind {
  if (value === 'document' || value === 'spreadsheet' || value === 'presentation' || value === 'pdf') {
    return value
  }
  throw new TypeError('embedded editor workspace kind is invalid')
}

function cloneBytes(value: unknown, label: string): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value)
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
  throw new TypeError(`${label} must be Uint8Array or ArrayBuffer`)
}

function viewFields(value: unknown): string[] {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, 'readOnly')
    ? ['readOnly', 'anchor'] : []
}
function normalizeView(input: Record<string, unknown>): Pick<EmbeddedWorkspaceConnection, 'readOnly' | 'anchor'> {
  if (!Object.hasOwn(input, 'readOnly')) return {}
  if (input.readOnly !== true) throw new TypeError('Invalid workspace read-only policy')
  if (input.anchor === null) return { readOnly: true, anchor: null }
  const value = input.anchor
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid workspace anchor')
  const anchor = value as Record<string, unknown>
  if (Object.keys(anchor).some(key => !['sheet', 'row', 'column', 'page', 'quote'].includes(key))
    || (anchor.quote !== undefined && (typeof anchor.quote !== 'string' || !anchor.quote.trim() || anchor.quote.length > 2000))
    || (anchor.sheet !== undefined && (typeof anchor.sheet !== 'string' || anchor.sheet.length < 1 || anchor.sheet.length > 255)))
    throw new TypeError('Invalid workspace anchor')
  for (const [key, max] of [['row', 1048576], ['column', 16384], ['page', 100000]] as const) {
    const n = anchor[key]
    if (n !== undefined && (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > max))
      throw new TypeError('Invalid workspace anchor')
  }
  return { readOnly: true, anchor: { ...anchor } }
}
