// Boundary: Workbench Renderer drag-and-drop presentation helper.
// Clears a stuck drop-target highlight when a drag ends anywhere.
//
// dragover sets a drop-active flag, but dragleave/drop do not reliably fire in
// every case (dropping on a nested child that stops propagation, dropping
// outside the target, or cancelling with Escape). `dragend` is the only event
// guaranteed to fire once per drag on the source and bubble to window, so we
// listen there to reset the highlight. Only active while a highlight is showing.
import { useEffect } from "react";

export function useDropActiveReset(
  active: boolean,
  setActive: (value: boolean) => void,
): void {
  useEffect(() => {
    if (!active) return;
    const reset = () => setActive(false);
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
    };
  }, [active, setActive]);
}
