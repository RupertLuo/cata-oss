import { CornerDownRight, MoreHorizontal, Trash2 } from "lucide-react";

import { canSteerFollowUp, type FollowUpItem } from "./follow-up-queue";
import "./FollowUpQueue.css";

export function FollowUpQueue({
  heldItemIds = [],
  items,
  onDelete,
  onGuide,
  steerable = true,
}: {
  /** Items automatic dispatch will not send again; only the customer can release them. */
  heldItemIds?: readonly string[];
  items: FollowUpItem[];
  onDelete: (itemId: string) => void;
  onGuide: (itemId: string) => void;
  /** A turn is still running, so only steerable drafts can join it. */
  steerable?: boolean;
}) {
  if (items.length === 0) return null;
  const held = new Set(heldItemIds);
  return (
    <ol aria-label="后续消息" className="follow-up-queue">
      {items.map((item) => {
        // Without a running turn the action starts the next turn, which accepts every draft.
        const requiresNextTurn = steerable && !canSteerFollowUp(item);
        const isHeld = held.has(item.id);
        return (
          <li
            className={`follow-up-item${isHeld ? " is-held" : ""}`}
            key={item.id}
          >
            <span className="follow-up-copy">{item.draft.prompt}</span>
            {isHeld ? (
              <small className="follow-up-hint">未自动发送，需你点“引导”后才会执行</small>
            ) : requiresNextTurn ? (
              <small className="follow-up-hint">含附件或 Skill，将在下一轮执行</small>
            ) : null}
            <span className="follow-up-actions">
              <button
                aria-label={`引导：${item.draft.prompt}`}
                disabled={requiresNextTurn}
                onClick={() => onGuide(item.id)}
                title={requiresNextTurn
                  ? "含附件或 Skill 的消息只能在下一轮执行"
                  : steerable ? "引导当前任务" : "立即发送"}
                type="button"
              >
                <CornerDownRight aria-hidden="true" size={15} />
                引导
              </button>
              <button
                aria-label={`删除：${item.draft.prompt}`}
                onClick={() => onDelete(item.id)}
                title="删除"
                type="button"
              >
                <Trash2 aria-hidden="true" size={15} />
              </button>
              <button aria-label={`更多：${item.draft.prompt}`} disabled title="更多" type="button">
                <MoreHorizontal aria-hidden="true" size={16} />
              </button>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
