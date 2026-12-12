import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  ActionConfirmationProvider,
  useActionConfirmationPreference,
} from "./action-confirmation-preference";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("ActionConfirmationProvider", () => {
  it("starts enabled and persists changes through the storage helper", () => {
    render(
      <ActionConfirmationProvider>
        <PreferenceProbe />
      </ActionConfirmationProvider>,
    );

    expect(screen.getByRole("button", { name: "enabled" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "enabled" }));
    expect(screen.getByRole("button", { name: "disabled" })).toBeVisible();
    expect(window.localStorage.getItem("catalyst.action-confirmation.enabled")).toBe("false");
  });
});

function PreferenceProbe() {
  const preference = useActionConfirmationPreference();
  return (
    <button
      aria-label={preference.enabled ? "enabled" : "disabled"}
      onClick={() => preference.setEnabled(!preference.enabled)}
      type="button"
    />
  );
}
