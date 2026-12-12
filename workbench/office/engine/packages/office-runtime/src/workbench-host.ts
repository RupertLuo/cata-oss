export interface WorkbenchViewOptions<View> {
  partition: string
  hostMode: 'workbench'
  beforeLoad(view: View): void
}

export interface StandaloneViewOptions<View> {
  partition?: string
  hostMode?: 'standalone'
  beforeLoad?(view: View): void
}

export type OfficeViewOptions<View> = WorkbenchViewOptions<View> | StandaloneViewOptions<View>

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`)
  }
  return value as Record<string, unknown>
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const keys = Reflect.ownKeys(value)
  if (
    keys.some((key) => typeof key !== 'string') ||
    keys.length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new TypeError(`${label} has invalid fields`)
  }
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

export function prepareWorkbenchView<View>(
  options: WorkbenchViewOptions<View>,
): WorkbenchViewOptions<View> {
  const input = record(options, 'Workbench view options')
  if (!Object.hasOwn(input, 'beforeLoad') || typeof input.beforeLoad !== 'function') {
    throw new TypeError('Workbench view beforeLoad must be a function')
  }
  exactKeys(input, ['partition', 'hostMode', 'beforeLoad'], 'Workbench view options')
  const partition = nonemptyString(input.partition, 'Workbench view partition')
  // The Workbench owns durable document state through its file session. Office
  // renderers need a fresh, isolated Chromium session, not a durable profile
  // per document; persistent random partitions otherwise accumulate on disk.
  if (
    partition.startsWith('persist:') ||
    !partition.startsWith('cata-office-') ||
    partition === 'cata-office-'
  ) {
    throw new TypeError('Workbench view partition must be an isolated nonpersistent Cata Office partition')
  }
  if (input.hostMode !== 'workbench') {
    throw new TypeError('Workbench view hostMode must be workbench')
  }
  return options
}

export class WorkbenchDiskAccessError extends Error {
  constructor(operation: string) {
    super(`Workbench renderer cannot use standalone disk operation: ${operation}`)
    this.name = 'WorkbenchDiskAccessError'
  }
}

export class WorkbenchSenderRegistry {
  private readonly senders = new Set<number>()

  register(senderId: number): void {
    if (!Number.isSafeInteger(senderId) || senderId <= 0) {
      throw new TypeError('Workbench sender ID must be a positive safe integer')
    }
    this.senders.add(senderId)
  }

  unregister(senderId: number): void {
    this.senders.delete(senderId)
  }

  isWorkbench(senderId: number): boolean {
    return this.senders.has(senderId)
  }

  assertStandaloneDiskAccess(senderId: number, operation: string): void {
    if (this.senders.has(senderId)) throw new WorkbenchDiskAccessError(operation)
  }
}

export const workbenchSenders = new WorkbenchSenderRegistry()
