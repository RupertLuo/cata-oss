// Boundary: Renderer-only presentation state. Account-private IDs must never use a device-global key.

export function accountScopedStorageKey(
  baseKey: string,
  accountId: string | null | undefined,
): string | null {
  const scope = accountId?.trim();
  if (!scope) return null;
  return `${baseKey}.account.${encodeURIComponent(scope)}`;
}
