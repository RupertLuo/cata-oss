import type { MinuteVersionResource } from "../../../local-backend/meeting";
import { CatalystSelect } from "../../../ui/components/select/CatalystSelect";

export function MinuteVersionSelect({
  label,
  onChange,
  value,
  versions,
}: {
  label: string;
  onChange(versionId: string): void;
  value: string;
  versions: MinuteVersionResource[];
}) {
  return (
    <CatalystSelect
      ariaLabel={`选择${label}版本`}
      onValueChange={onChange}
      options={versions.map((version) => ({
        label: formatVersionTime(version.modifiedAtMs),
        value: version.versionId,
      }))}
      value={value}
    />
  );
}

function formatVersionTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  ].join(" ");
}
