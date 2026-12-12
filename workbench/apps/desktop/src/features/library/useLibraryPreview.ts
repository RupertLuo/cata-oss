import { useEffect, useRef, useState } from "react";
import type { AppFailure } from "../../local-backend/app-failure";
import type {
  DraftInsert,
  TransferStationItem,
} from "../../local-backend/transfer-station";
import { libraryFailure } from "./failure";

export function useLibraryPreview(
  items: TransferStationItem[],
  resolve: ((id: string) => Promise<DraftInsert>) | undefined,
  setFailure: (failure: AppFailure | null) => void,
) {
  const [preview, setPreview] = useState<{
    item: TransferStationItem;
    insert: DraftInsert;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState<string | null>(null);
  const previewGeneration = useRef(0);
  const previewTrigger = useRef<HTMLElement | null>(null);
  useEffect(
    () => () => {
      previewGeneration.current++;
    },
    [],
  );
  useEffect(() => {
    if (preview && !items.some((item) => item.id === preview.item.id))
      setPreview(null);
  }, [items, preview]);
  const openPreview = async (
    item: TransferStationItem,
    trigger: HTMLElement,
  ) => {
    if (item.status !== "ready" || !resolve) return;
    previewTrigger.current = trigger;
    const generation = ++previewGeneration.current;
    setPreviewLoading(item.id);
    setFailure(null);
    try {
      const insert = await resolve(item.id);
      if (previewGeneration.current === generation)
        setPreview({ item, insert });
    } catch (error) {
      if (previewGeneration.current === generation)
        setFailure(libraryFailure(error));
    } finally {
      if (previewGeneration.current === generation) setPreviewLoading(null);
    }
  };
  const closePreview = () => {
    previewGeneration.current++;
    setPreview(null);
    setPreviewLoading(null);
    previewTrigger.current?.focus();
  };
  return { preview, previewLoading, openPreview, closePreview };
}
