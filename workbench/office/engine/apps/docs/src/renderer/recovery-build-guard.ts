export async function runRecoveryBuildOnce(
  inFlight: { current: boolean },
  build: () => Promise<void>,
): Promise<boolean> {
  if (inFlight.current) return false
  inFlight.current = true
  try {
    await build()
    return true
  } finally {
    inFlight.current = false
  }
}
