import { useCallback, useEffect, useState } from "react";

export interface TransferStationComposerFeedback {
  dismiss(itemId: string): void;
  errors: Readonly<Record<string, string>>;
  report(itemId: string, error: string | null): void;
}

export function useTransferStationComposerFeedback(
  itemIds: readonly string[],
): TransferStationComposerFeedback {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const itemFingerprint = [...itemIds].sort().join("\0");

  const dismiss = useCallback((itemId: string) => {
    setErrors((current) => withoutItem(current, itemId));
  }, []);
  const report = useCallback((itemId: string, error: string | null) => {
    setErrors((current) => error === null
      ? withoutItem(current, itemId)
      : { ...current, [itemId]: error });
  }, []);

  useEffect(() => {
    const currentIds = new Set(itemFingerprint ? itemFingerprint.split("\0") : []);
    setErrors((current) => {
      const remaining = Object.entries(current)
        .filter(([itemId]) => currentIds.has(itemId));
      return remaining.length === Object.keys(current).length
        ? current
        : Object.fromEntries(remaining);
    });
  }, [itemFingerprint]);

  return { dismiss, errors, report };
}

function withoutItem(
  current: Record<string, string>,
  itemId: string,
): Record<string, string> {
  if (!(itemId in current)) return current;
  const next = { ...current };
  delete next[itemId];
  return next;
}
