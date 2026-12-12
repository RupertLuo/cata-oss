// Boundary: keeps explorer-local renders from committing the conversation timeline.

import { memo } from "react";

import {
  ConversationWorkspace,
  type ConversationWorkspaceProps,
} from "../conversation/ConversationWorkspace";

export interface ConversationMainRegionProps {
  onRender?: () => void;
  workspaceProps: ConversationWorkspaceProps;
}

export const ConversationMainRegion = memo(function ConversationMainRegion({
  onRender,
  workspaceProps,
}: ConversationMainRegionProps) {
  onRender?.();
  return <ConversationWorkspace {...workspaceProps} />;
});
