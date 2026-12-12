import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ConversationWorkspaceProps } from "../conversation/ConversationWorkspace";
import { ConversationMainRegion } from "./ConversationMainRegion";

vi.mock("../conversation/ConversationWorkspace", () => ({
  ConversationWorkspace: () => null,
}));

describe("ConversationMainRegion", () => {
  it("does not rerender for a parent update when workspace props are identical", () => {
    const onRender = vi.fn();
    const workspaceProps = {} as ConversationWorkspaceProps;
    const view = render(
      <ConversationMainRegion
        onRender={onRender}
        workspaceProps={workspaceProps}
      />,
    );
    expect(onRender).toHaveBeenCalledTimes(1);

    view.rerender(
      <ConversationMainRegion
        onRender={onRender}
        workspaceProps={workspaceProps}
      />,
    );
    expect(onRender).toHaveBeenCalledTimes(1);
  });
});
