import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { MeetingTranscriptionProgress } from "./MeetingTranscriptionProgress";

afterEach(cleanup);

describe("MeetingTranscriptionProgress", () => {
  it("renders a truthful percentage and ETA when FunASR reports totals", () => {
    render(
      <MeetingTranscriptionProgress
        progress={{
          stage: "transcribing",
          processedMs: 120_000,
          totalMs: 300_000,
          completedSegments: 8,
          totalSegments: 20,
          estimatedRemainingMs: 180_000,
        }}
        title="高质量逐字稿生成进度"
      />,
    );

    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("8 / 20 个片段")).toBeVisible();
    expect(screen.getByText("预计剩余约 3 分钟")).toBeVisible();
  });

  it("shows processed duration without inventing a percentage", () => {
    render(
      <MeetingTranscriptionProgress
        progress={{
          stage: "transcribing",
          processedMs: 120_000,
          totalMs: null,
          completedSegments: 8,
          totalSegments: null,
          estimatedRemainingMs: null,
        }}
        title="高质量逐字稿生成进度"
      />,
    );

    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByText("已处理 02:00")).toBeVisible();
    expect(screen.getByText("已完成 8 个片段")).toBeVisible();
  });

  it("shows only the supplied stage title while progress is unavailable", () => {
    render(
      <MeetingTranscriptionProgress
        progress={null}
        title="正在保存会议"
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("正在保存会议");
  });
});
