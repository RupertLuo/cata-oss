import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadResource } from "../../local-backend/contracts";
import { foldChatNotification } from "../../state/codex-runtime-fold";
import { ConversationTimeline } from "./ConversationTimeline";
import { buildConversationTimelineRows } from "./conversation-timeline-view-model";
import fixtures from "../../../../../crates/protocol/tests/fixtures/user-input-history.json";

afterEach(cleanup);

it("keeps native answers in chronological history after pending requests disappear and the view reopens", () => {
  const before: ThreadResource = {
    id: "t",
    name: null,
    preview: "",
    ephemeral: false,
    modelProvider: "test",
    cwd: "/fixture",
    turns: [
      {
        id: "turn",
        state: "inProgress",
        items: [
          {
            id: "u",
            kind: "userMessage",
            state: "completed",
            text: "帮我写篇文章",
          },
          {
            id: "a",
            kind: "agentMessage",
            state: "completed",
            text: "先确认读者和风格。",
          },
        ],
      },
    ],
  };
  const params = { threadId: "t", turnId: "turn", item: fixtures[0].wire };
  const first = foldChatNotification({ t: before }, "item/completed", params)!;
  const replay = foldChatNotification(first, "item/completed", params)!;
  const after = foldChatNotification(replay, "item/completed", {
    threadId: "t",
    turnId: "turn",
    item: {
      id: "continued",
      type: "agentMessage",
      text: "下面用适合初学者的例子来说明。",
    },
  })!.t;
  expect(
    after.turns[0].items.filter((item) => item.kind === "userInput"),
  ).toHaveLength(1);
  const rows = buildConversationTimelineRows(after.turns);
  const answerRow = rows.find(
    (row) => row.kind === "user" && row.item.kind === "userInput",
  );
  expect(answerRow?.kind === "user" && answerRow.isTurnInputMessage).toBe(
    false,
  );
  const timeline = () => (
    <ConversationTimeline
      thread={after}
      interactions={[]}
      onRespond={vi.fn(async () => undefined)}
      surface="main"
    />
  );
  const view = render(timeline());
  expect(
    screen.getByRole("region", { name: "已提交的回答" }),
  ).toHaveTextContent("写给谁？初学者");
  expect(
    screen.getByRole("region", { name: "已提交的回答" }),
  ).toHaveTextContent("简洁、多用例子");
  expect(
    screen.queryByRole("button", { name: "提交回答" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText("下面用适合初学者的例子来说明。")).toBeVisible();
  view.unmount();
  render(timeline());
  expect(screen.getAllByRole("region", { name: "已提交的回答" })).toHaveLength(
    1,
  );
});
