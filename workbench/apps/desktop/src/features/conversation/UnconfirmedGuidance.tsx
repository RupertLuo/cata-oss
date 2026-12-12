import { RotateCcw, Trash2 } from "lucide-react";

import type { DiscardedGuidance } from "../../state/workbench-store";
import "./FollowUpQueue.css";

/**
 * Guidance the Local Backend accepted but that never showed up in the thread before a hydration or
 * resync dropped its record. Nobody can tell whether the Runtime ran it, so it is neither replayed
 * nor thrown away: the customer sees the exact message and decides.
 */
export function UnconfirmedGuidance({
  items,
  onDismiss,
  onResend,
}: {
  items: readonly DiscardedGuidance[];
  onDismiss: (id: string) => void;
  onResend: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ol aria-label="未确认送达的消息" className="follow-up-queue">
      {items.map((item) => (
        <li className="follow-up-item is-held" key={item.id}>
          <span className="follow-up-copy">{item.prompt}</span>
          <small className="follow-up-hint">
            无法确认是否已执行，请你决定是否重新发送
          </small>
          <span className="follow-up-actions">
            <button
              aria-label={`重新发送：${item.prompt}`}
              onClick={() => onResend(item.id)}
              title="重新发送"
              type="button"
            >
              <RotateCcw aria-hidden="true" size={15} />
              重新发送
            </button>
            <button
              aria-label={`丢弃：${item.prompt}`}
              onClick={() => onDismiss(item.id)}
              title="丢弃"
              type="button"
            >
              <Trash2 aria-hidden="true" size={15} />
            </button>
          </span>
        </li>
      ))}
    </ol>
  );
}
