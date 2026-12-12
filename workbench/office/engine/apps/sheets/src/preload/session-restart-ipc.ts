import { z } from 'zod'

import { workbookFileSchema, type WorkbookFile } from '../shared/desktop-api'

const CHANNEL = 'sheets:session-restarted'
const restartPayloadSchema = z
  .object({ file: workbookFileSchema, previousSessionId: z.string().uuid() })
  .strict()

export interface SessionRestartedPayload {
  readonly file: WorkbookFile
  readonly previousSessionId: string
}

interface RendererIpcSubscription {
  on(channel: string, listener: (event: unknown, payload: unknown) => void): unknown
  removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): unknown
}

export function parseSessionRestartedPayload(input: unknown): SessionRestartedPayload {
  try {
    return restartPayloadSchema.parse(copyStrictPlainData(input))
  } catch {
    throw new Error('Invalid session restart payload.')
  }
}

export function subscribeSessionRestarted(
  ipc: RendererIpcSubscription,
  callback: (payload: SessionRestartedPayload) => void,
): () => void {
  const listener = (_event: unknown, payload: unknown): void => {
    try {
      callback(parseSessionRestartedPayload(payload))
    } catch {
      // Invalid main-to-renderer payloads are ignored without invoking the callback.
    }
  }
  ipc.on(CHANNEL, listener)
  return () => ipc.removeListener(CHANNEL, listener)
}

function copyStrictPlainData(value: unknown): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value
  }
  // Main-to-renderer IPC is structured-cloned before this preload callback;
  // Proxies cannot cross that boundary. Keep this browser-safe so the
  // sandboxed preload never imports Node's util.types.isProxy.
  if (typeof value !== 'object') throw new Error('Non-plain IPC value.')
  if (Array.isArray(value)) {
    const descriptors = Object.getOwnPropertyDescriptors(value)
    for (const key of Reflect.ownKeys(descriptors)) {
      if (key === 'length') continue
      if (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key)) {
        throw new Error('Invalid array property.')
      }
      const descriptor = descriptors[key]
      if (!descriptor?.enumerable || descriptor.get || descriptor.set) {
        throw new Error('Invalid array descriptor.')
      }
    }
    return value.map((entry) => copyStrictPlainData(entry))
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error('Non-plain IPC object.')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const copy: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string') throw new Error('Symbol IPC property.')
    const descriptor = descriptors[key]
    if (!descriptor?.enumerable || descriptor.get || descriptor.set) {
      throw new Error('Invalid IPC descriptor.')
    }
    copy[key] = copyStrictPlainData(descriptor.value)
  }
  return copy
}
