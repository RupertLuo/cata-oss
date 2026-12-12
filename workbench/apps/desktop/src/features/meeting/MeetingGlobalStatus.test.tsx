import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { idleMeetingTranscription } from "../../state/meeting-transcription";
import { MeetingGlobalStatus } from "./MeetingGlobalStatus";

afterEach(cleanup);

describe("MeetingGlobalStatus", () => {
  it("shows only compact recording or saving status and returns to Meeting", () => {
    const onOpen = vi.fn();
    const view = render(
      <MeetingGlobalStatus
        onOpen={onOpen}
        resource={{
          ...idleMeetingTranscription(),
          source: "offlineLive",
          state: "recording",
        }}
      />,
    );
    const status = screen.getByRole("button", { name: "返回会议：会议正在录制" });
    expect(status).toBeVisible();
    expect(screen.queryByRole("log")).not.toBeInTheDocument();
    fireEvent.click(status);
    expect(onOpen).toHaveBeenCalledOnce();

    view.rerender(
      <MeetingGlobalStatus
        onOpen={onOpen}
        resource={{
          ...idleMeetingTranscription(),
          source: "offlineLive",
          state: "transcribing",
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "返回会议：会议正在保存" })).toBeVisible();
  });

  it("renders nothing for terminal state", () => {
    const { container } = render(
      <MeetingGlobalStatus
        onOpen={vi.fn()}
        resource={idleMeetingTranscription()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
