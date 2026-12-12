import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RelativeTimeClockProvider,
  useRelativeTimeClock,
} from "./RelativeTimeClock";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function ClockValue() {
  return <output>{useRelativeTimeClock()}</output>;
}

describe("RelativeTimeClockProvider", () => {
  it("ticks at the next minute boundary and then once per minute", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-04T00:00:30.000Z"));
    render(
      <RelativeTimeClockProvider>
        <ClockValue />
      </RelativeTimeClockProvider>,
    );
    expect(screen.getByText(String(Date.now()))).toBeVisible();

    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByText(String(Date.parse("2026-08-04T00:01:00.000Z")))).toBeVisible();

    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText(String(Date.parse("2026-08-04T00:02:00.000Z")))).toBeVisible();
  });

  it("requires a provider", () => {
    expect(() => render(<ClockValue />)).toThrow("RelativeTimeClockProvider");
  });
});
