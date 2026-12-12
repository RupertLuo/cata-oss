import { type LucideIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import type { ConversationHistoryProjection } from "./conversation-navigation";

export function ConversationHistorySection({
  defaultExpanded = true,
  expandOnHistoryChange = false,
  history,
  icon: Icon,
  label,
  labelContent,
  onOpen,
  renderRow,
}: {
  defaultExpanded?: boolean;
  expandOnHistoryChange?: boolean;
  history: ConversationHistoryProjection;
  icon: LucideIcon;
  label: string;
  /**
   * Optional rich rendering of `label`. `label` stays the accessible name either
   * way, so decorating a word for the eye never changes what a screen reader says.
   */
  labelContent?: ReactNode;
  onOpen: () => void;
  renderRow: (threadId: string) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (expandOnHistoryChange && history.all.length > 0) setExpanded(true);
  }, [expandOnHistoryChange, history.all.length]);
  const visible = showAll ? history.all : history.collapsed;
  const toggleExpanded = () => {
    setShowAll(false);
    setExpanded((current) => !current);
  };

  return (
    <section aria-label={label} className="conversation-history-section">
      <header className="conversation-history-header">
        <button
          aria-expanded={expanded}
          aria-label={`打开${label}`}
          className="conversation-history-launcher"
          onClick={() => {
            toggleExpanded();
            onOpen();
          }}
          type="button"
        >
          <Icon aria-hidden="true" size={16} />
          <span>{labelContent ?? label}</span>
        </button>
      </header>
      {expanded ? (
        <div className="conversation-history-list">
          {visible.map(renderRow)}
          {!showAll && history.remaining > 0 ? (
            <button className="conversation-history-more" onClick={() => setShowAll(true)} type="button">
              展开更多 ({history.remaining})
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
