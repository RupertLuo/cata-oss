export interface ProductionSaveRecoveryOrchestrator {
  save<T>(currentPath: string, operation: () => Promise<T>): Promise<T>
  saveAs<T>(previousPath: string | undefined, operation: () => Promise<T>): Promise<T>
  saveNew<T>(previousPath: string | undefined, operation: () => Promise<T>): Promise<T>
}

/**
 * Production save gate: revoke old renderer build capabilities synchronously,
 * then enter the first async dialog/generation/validation step. Revocation does
 * not remove the existing recovery copy; successful save bookkeeping does that.
 */
export function createProductionSaveRecoveryOrchestrator(
  revoke: (path: string) => void,
): ProductionSaveRecoveryOrchestrator {
  function run<T>(path: string | undefined, operation: () => Promise<T>): Promise<T> {
    if (path !== undefined) revoke(path)
    return operation()
  }

  return {
    save: (currentPath, operation) => run(currentPath, operation),
    saveAs: (previousPath, operation) => run(previousPath, operation),
    saveNew: (previousPath, operation) => run(previousPath, operation),
  }
}
