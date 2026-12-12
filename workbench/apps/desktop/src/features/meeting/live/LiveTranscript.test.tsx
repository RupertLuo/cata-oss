import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { LiveTranscript } from "./LiveTranscript";

afterEach(cleanup);

describe("LiveTranscript", () => {
  it("distinguishes finalized text without a speaker from pending recognition", () => {
    const {container} = render(<LiveTranscript segments={[
      {startMs: 0, endMs: 514, text: "嗯", speaker: null},
      {startMs: 1000, endMs: null, text: "稍等", speaker: null},
    ]} />);
    const labels = [...container.querySelectorAll("article strong")].map((node) => node.textContent);
    expect(labels).toEqual(["说话人未确定", "识别中"]);
  });

  it("mounts only the current window for a long transcript", () => {
    const segments = Array.from({ length: 1_000 }, (_, index) => ({
      startMs: index * 1_000,
      endMs: (index + 1) * 1_000,
      speaker: `SPK${index % 2}`,
      text: `第 ${index + 1} 段`,
    }));
    const { container } = render(<LiveTranscript segments={segments} sessionKey="long-session" />);

    expect(container.querySelectorAll("article").length).toBeLessThanOrEqual(6);
    const log = screen.getByRole("log", { name: "实时逐字稿" });
    expect(within(log).getByText("第 1000 段")).toBeVisible();
    expect(within(log).queryByText("第 1 段")).not.toBeInTheDocument();

    Object.defineProperties(log, {
      clientHeight: { configurable: true, value: 192 },
      scrollHeight: { configurable: true, value: 96_000 },
      scrollTop: { configurable: true, value: 48_000, writable: true },
    });
    fireEvent.scroll(log);

    expect(within(log).getByText("第 501 段")).toBeVisible();
    expect(within(log).queryByText("第 1000 段")).not.toBeInTheDocument();
    expect(container.querySelectorAll("article").length).toBeLessThanOrEqual(12);
  });

  it("detaches beyond 24px and never forces new segments into view", () => {
    const first = { startMs: 0, endMs: 1_000, speaker: "SPK0", text: "第一段" };
    const view = render(<LiveTranscript segments={[first]} />);
    const log = screen.getByRole("log", { name: "实时逐字稿" });
    Object.defineProperties(log, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, value: 100, writable: true },
    });
    fireEvent.scroll(log);
    expect(screen.getByRole("button", { name: "回到最新" })).toBeVisible();

    view.rerender(
      <LiveTranscript
        segments={[
          first,
          { startMs: 1_000, endMs: null, speaker: "SPK1", text: "第二段" },
        ]}
      />,
    );
    expect(log.scrollTop).toBe(100);
    expect(screen.getByText("SPK1")).toBeVisible();
    expect(screen.getByText("00:01")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "回到最新" }));
    expect(log.scrollTop).toBe(400);
  });

  it("keeps following while the user is within 24px of the bottom", () => {
    const first = { startMs: 0, endMs: 1_000, speaker: null, text: "识别中" };
    const view = render(<LiveTranscript segments={[first]} />);
    const log = screen.getByRole("log", { name: "实时逐字稿" });
    Object.defineProperties(log, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, value: 280, writable: true },
    });
    fireEvent.scroll(log);
    expect(screen.queryByRole("button", { name: "回到最新" })).not.toBeInTheDocument();

    view.rerender(
      <LiveTranscript
        segments={[
          first,
          { startMs: 1_000, endMs: 2_000, speaker: "SPK0", text: "新内容" },
        ]}
      />,
    );
    expect(log.scrollTop).toBe(400);
  });
});
