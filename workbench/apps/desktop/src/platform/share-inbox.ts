// Boundary: Renderer platform adapter for the native share inbox.
import type { TurnAttachment } from "../local-backend/contracts";

export interface SharedBatch {
  id: string;
  createdAt?: string;
  files: { name: string; size: number }[];
  imported: boolean;
  title?: string;
  preview?: string;
  messageCount?: number;
  conversationDate?: string;
  expanded?: boolean;
  warning?: string;
  error?: string;
}
export interface ShareInboxBridge {
  list(): Promise<SharedBatch[]>;
  attachments(id: string): Promise<TurnAttachment[]>;
  acknowledge(id: string): Promise<void>;
  reveal(): Promise<void>;
  settings(): Promise<void>;
  onChange(callback: () => void): () => void;
}

export function hasShareInboxSupport(): boolean {
  return Boolean(window.catalystDesktop?.shareInbox);
}

function nativeInbox(): ShareInboxBridge {
  const bridge = window.catalystDesktop?.shareInbox;
  if (!bridge) throw new Error("当前平台暂不支持系统分享。");
  return bridge;
}

export const shareInbox: ShareInboxBridge = {
  list: () => nativeInbox().list(),
  attachments: (id) => nativeInbox().attachments(id),
  acknowledge: (id) => nativeInbox().acknowledge(id),
  reveal: () => nativeInbox().reveal(),
  settings: () => nativeInbox().settings(),
  onChange: (callback) => nativeInbox().onChange(callback),
};
