import type { RssSourceGroupResource } from "../../../local-backend/selected-channel/rss/contracts";

const OPTIONS: Array<{
  label: string;
  value: RssSourceGroupResource | null;
}> = [
  { label: "全部", value: null },
  { label: "中国", value: "CHINA" },
  { label: "海外", value: "GLOBAL" },
];

export function RssSourceGroupFilter({
  available,
  onChange,
  value,
}: {
  available: ReadonlySet<RssSourceGroupResource>;
  onChange(value: RssSourceGroupResource | null): void;
  value: RssSourceGroupResource | null;
}): React.JSX.Element {
  return (
    <div aria-label="信息区域" className="rss-source-group-filter" role="group">
      {OPTIONS.map((option) => (
        <button
          aria-pressed={option.value === value}
          className={`rss-source-group-option${option.value === value ? " is-active" : ""}`}
          disabled={option.value !== null && !available.has(option.value)}
          key={option.value ?? "all"}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
