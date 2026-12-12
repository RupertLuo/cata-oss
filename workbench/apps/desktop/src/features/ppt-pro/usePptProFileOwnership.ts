// Boundary: PPT Pro Renderer file-handle ownership; releases UI-owned opaque handles and never
// reads files, materializes inputs, or decides Local Backend lease state.

import { useCallback, useEffect, useRef } from "react";

import type { PptProFile } from "../../local-backend/ppt-pro/contracts";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export function mergePptProFileSelection<T extends Pick<PptProFile, "id">>(
  current: T[],
  incoming: T[],
  limit: number,
): { accepted: T[]; rejected: T[] } {
  const accepted = [...current];
  const known = new Set(current.map((file) => file.id));
  const rejected: T[] = [];
  for (const file of incoming) {
    if (known.has(file.id)) continue;
    known.add(file.id);
    if (accepted.length < limit) {
      accepted.push(file);
    } else {
      rejected.push(file);
    }
  }
  return { accepted, rejected };
}
export function usePptProFileOwnership(
  releaseFile: (fileId: string) => Promise<void>,
) {
  const owned = useRef(new Set<string>());
  const active = useRef(true);
  const releaseFileRef = useRef(releaseFile);
  releaseFileRef.current = releaseFile;

  const track = useCallback((files: Array<Pick<PptProFile, "id">>) => {
    if (!active.current) {
      for (const file of files) {
        // error-policy: best-effort post-disposal file release cannot restore abandoned UI ownership
        void releaseFileRef.current(file.id).catch((error) => {
          recordBestEffortFailure("ppt-pro.file.release", error);
        });
      }
      return;
    }
    for (const file of files) owned.current.add(file.id);
  }, []);

  const transfer = useCallback((fileIds: string[]) => {
    for (const fileId of fileIds) owned.current.delete(fileId);
  }, []);

  const release = useCallback((fileIds: string[]) => {
    const releasable = fileIds.filter((fileId) => owned.current.delete(fileId));
    for (const fileId of releasable) {
      // error-policy: best-effort explicit file release cannot restore transferred UI ownership
      void releaseFileRef.current(fileId).catch((error) => {
        recordBestEffortFailure("ppt-pro.file.release", error);
      });
    }
  }, []);

  useEffect(() => {
    // React StrictMode replays setup after its development-only cleanup. Restore the mounted
    // state so files selected after that replay remain owned until submit, removal, or unmount.
    active.current = true;
    return () => {
      active.current = false;
      const remaining = [...owned.current];
      owned.current.clear();
      for (const fileId of remaining) {
        // error-policy: best-effort unmount file release cannot change disposed component state
        void releaseFileRef.current(fileId).catch((error) => {
          recordBestEffortFailure("ppt-pro.file.release", error);
        });
      }
    };
  }, []);

  return { release, track, transfer };
}
