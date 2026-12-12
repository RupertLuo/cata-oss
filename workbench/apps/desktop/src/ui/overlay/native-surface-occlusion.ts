import { useModalOverlayPresent } from "./modal-overlay-presence";
import { useOverlayOcclusionPresent } from "./overlay-occlusion-presence";

export function useNativeSurfaceOccluded(): boolean {
  const modalPresent = useModalOverlayPresent();
  const overlayPresent = useOverlayOcclusionPresent();

  return modalPresent || overlayPresent;
}
