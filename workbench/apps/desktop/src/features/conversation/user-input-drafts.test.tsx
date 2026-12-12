import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingInteraction } from "../../local-backend/contracts";
import { InteractionCard } from "./InteractionCard";
import {
  UserInputDraftProvider,
  UserInputDraftRegistry,
} from "./user-input-drafts";

afterEach(cleanup);

const request: PendingInteraction = {
  id: "question",
  threadId: "writing",
  turnId: "turn",
  itemId: "call",
  kind: "userInput",
  expiresAtMs: Date.now() + 60_000,
  questions: [
    {
      id: "reader",
      header: "读者",
      question: "写给谁？",
      isOther: false,
      isSecret: false,
    },
    {
      id: "secret",
      header: "密码",
      question: "提供密码",
      isOther: false,
      isSecret: true,
    },
  ],
};

describe("native question drafts", () => {
  it("restores the active question and ordinary answers across task navigation, without retaining secrets", () => {
    const respond = vi.fn(async () => undefined);
    const app = (visible: boolean) => (
      <UserInputDraftProvider
        scopeKey="account-a/service-1"
        requests={[request]}
      >
        {visible ? (
          <InteractionCard interaction={request} onRespond={respond} />
        ) : (
          <p>另一个任务</p>
        )}
      </UserInputDraftProvider>
    );
    const view = render(app(true));
    fireEvent.change(screen.getByRole("textbox", { name: "读者" }), {
      target: { value: "初学者" },
    });
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    fireEvent.change(screen.getByLabelText("密码"), {
      target: { value: "secret-draft-sentinel" },
    });
    view.rerender(app(false));
    view.rerender(app(true));
    expect(screen.getByLabelText("密码")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "上一题" }));
    expect(screen.getByRole("textbox", { name: "读者" })).toHaveValue("初学者");
    expect(respond).not.toHaveBeenCalled();
  });

  it("clears drafts on authority/service replacement and authoritative request removal", () => {
    const app = (scope: string, pending = true) => (
      <UserInputDraftProvider
        scopeKey={scope}
        requests={pending ? [request] : []}
      >
        {pending ? (
          <InteractionCard
            interaction={request}
            onRespond={vi.fn(async () => undefined)}
          />
        ) : null}
      </UserInputDraftProvider>
    );
    const view = render(app("a"));
    fireEvent.change(screen.getByRole("textbox", { name: "读者" }), {
      target: { value: "账号 A 的草稿" },
    });
    view.rerender(app("b"));
    expect(screen.getByRole("textbox", { name: "读者" })).toHaveValue("");
    view.rerender(app("a"));
    expect(screen.getByRole("textbox", { name: "读者" })).toHaveValue("");
    fireEvent.change(screen.getByRole("textbox", { name: "读者" }), {
      target: { value: "已结束请求的草稿" },
    });
    view.rerender(app("a", false));
    view.rerender(app("a"));
    expect(screen.getByRole("textbox", { name: "读者" })).toHaveValue("");
  });

  it("rejects late writes and mismatched request identities, and returns detached values", () => {
    const registry = new UserInputDraftRegistry();
    registry.retain([request]);
    registry.write(request, {
      answers: { reader: "学生", secret: "private" },
      other: { secret: "private" },
      questionIndex: 1,
    });
    expect(JSON.stringify(registry.read(request))).not.toContain("private");
    const copy = registry.read(request)!;
    copy.answers.reader = "changed";
    expect(registry.read(request)?.answers.reader).toBe("学生");
    expect(
      registry.read({ ...request, threadId: "another-task" }),
    ).toBeUndefined();
    expect(registry.read({ ...request, questions: [] })).toBeUndefined();
    registry.retain([]);
    registry.write(request, copy);
    expect(registry.read(request)).toBeUndefined();
  });
});
