import { useState } from "react";

export function ExpandableText({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = value.length > 240;
  return (
    <div className={`followed-company-expandable ${expanded ? "is-expanded" : "is-collapsed"}`}>
      <p>{value}</p>
      {collapsible ? (
        <button onClick={() => setExpanded((current) => !current)} type="button">
          {expanded ? "收起" : "展开全文"}
        </button>
      ) : null}
    </div>
  );
}
