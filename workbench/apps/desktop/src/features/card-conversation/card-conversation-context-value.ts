// Keep Context identity outside the refreshed component module, as with LibraryContext.
// Lazy consumers and the mounted Provider must share the same object across Fast Refresh.
import {
  createContext,
  useContext,
  type DragEvent,
  type MouseEvent,
  type KeyboardEvent,
} from "react";

export const CARD_CONTEXT_MIME = "application/x-catalyst-card-context";
export interface CardContext {
  title: string;
  text: string;
}
export interface CardConversation {
  enabled: boolean;
  canSend(threadId: string | null): boolean;
  openMenu(
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    content: CardContext,
  ): void;
  startDrag(event: DragEvent, content: CardContext): void;
  endDrag(): void;
  readDrag(transfer: DataTransfer): CardContext | null;
  send(content: CardContext, threadId: string | null): void;
}
export const CardConversationContext = createContext<CardConversation | null>(
  null,
);
export const useCardConversation = () => useContext(CardConversationContext);
