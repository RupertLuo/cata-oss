export function safeTabSend(input: {
  readonly isCurrent: () => boolean
  readonly isDestroyed: () => boolean
  readonly send: (channel: string, payload: unknown) => unknown
  readonly channel: string
  readonly payload: unknown
}): boolean {
  try {
    if (!input.isCurrent() || input.isDestroyed()) return false
    input.send(input.channel, input.payload)
    return true
  } catch {
    return false
  }
}

export function safeHostCallback<TPayload>(
  callback: ((id: number, payload: TPayload) => unknown) | undefined,
  id: number,
  payload: TPayload,
): boolean {
  if (!callback) return false
  try {
    callback(id, payload)
    return true
  } catch {
    return false
  }
}
