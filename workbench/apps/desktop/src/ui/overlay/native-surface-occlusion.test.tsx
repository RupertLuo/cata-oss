import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalystDialog } from "../components/dialog/CatalystDialog";
import { useModalOverlayRegistration } from "./modal-overlay-presence";
import { useNativeSurfaceOccluded } from "./native-surface-occlusion";
import { useOverlayOcclusionRegistration } from "./overlay-occlusion-presence";

afterEach(cleanup);

function Probe() {
  return <output>{useNativeSurfaceOccluded() ? "occluded" : "visible"}</output>;
}

function Modal({ active }: { active: boolean }) {
  useModalOverlayRegistration(active);
  return null;
}

function Overlay({ active }: { active: boolean }) {
  useOverlayOcclusionRegistration(active);
  return null;
}

describe("useNativeSurfaceOccluded", () => {
  it("remains occluded until modal and non-modal overlays both close", () => {
    const view = render(
      <>
        <Probe />
        <Modal active />
        <Overlay active />
      </>,
    );

    expect(screen.getByText("occluded")).toBeVisible();

    view.rerender(
      <>
        <Probe />
        <Modal active={false} />
        <Overlay active />
      </>,
    );

    expect(screen.getByText("occluded")).toBeVisible();

    view.rerender(
      <>
        <Probe />
        <Modal active={false} />
        <Overlay active={false} />
      </>,
    );

    expect(screen.getByText("visible")).toBeVisible();
  });

  it("observes modal presence registered by CatalystDialog", () => {
    const onOpenChange = vi.fn();
    const view = render(
      <>
        <Probe />
        <CatalystDialog.Root onOpenChange={onOpenChange} open={false}>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>Preview</CatalystDialog.Title>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      </>,
    );

    expect(screen.getByText("visible")).toBeVisible();

    view.rerender(
      <>
        <Probe />
        <CatalystDialog.Root onOpenChange={onOpenChange} open>
          <CatalystDialog.Portal>
            <CatalystDialog.Viewport>
              <CatalystDialog.Popup>
                <CatalystDialog.Title>Preview</CatalystDialog.Title>
              </CatalystDialog.Popup>
            </CatalystDialog.Viewport>
          </CatalystDialog.Portal>
        </CatalystDialog.Root>
      </>,
    );

    expect(screen.getByText("occluded")).toBeVisible();
  });
});
