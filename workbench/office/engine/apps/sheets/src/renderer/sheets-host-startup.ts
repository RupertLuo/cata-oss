export interface StartupWorkbook<Worksheet> {
  getActiveSheet(): Worksheet | null
}

export function installWorkbookWhenReady<
  Worksheet,
  Workbook extends StartupWorkbook<Worksheet>,
>(options: {
  isCurrent(): boolean
  getActiveWorkbook(): Workbook | null
  /** false means the facade exists but its render controllers are not ready. */
  install(workbook: Workbook, worksheet: Worksheet): void | boolean
  schedule?(callback: () => void): void
  maxAttempts?: number
  onUnavailable?(): void
}): void {
  const schedule = options.schedule ?? ((callback) => setTimeout(callback, 32))
  const maxAttempts = options.maxAttempts ?? 500
  let attempts = 0

  const attempt = (): void => {
    if (!options.isCurrent()) return
    let workbook: Workbook | null = null
    let worksheet: Worksheet | null = null
    try {
      workbook = options.getActiveWorkbook()
      worksheet = workbook?.getActiveSheet() ?? null
    } catch {
      // Univer registers the facade before every render controller is ready.
      // Treat that transient lifecycle window exactly like a missing workbook.
    }
    if (workbook && worksheet) {
      if (options.install(workbook, worksheet) !== false) return
    }
    attempts += 1
    if (attempts >= maxAttempts) {
      options.onUnavailable?.()
      return
    }
    schedule(attempt)
  }

  schedule(attempt)
}
