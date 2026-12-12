import type { WorkbenchThemeId } from "../../platform/workbench-theme";
import { CatalystRadioGroup } from "../../ui/components/form/CatalystRadioGroup";
import { WORKBENCH_THEMES } from "./theme-registry";

export function ThemePicker({
  onChange,
  value,
}: {
  onChange: (theme: WorkbenchThemeId) => void;
  value: WorkbenchThemeId;
}) {
  return (
    <CatalystRadioGroup.Root
      aria-label="主题"
      className="theme-picker"
      name="workbench-theme"
      onValueChange={(nextValue) => onChange(nextValue)}
      value={value}
    >
      {WORKBENCH_THEMES.map((theme) => (
        <label className="theme-card" data-selected={theme.id === value} key={theme.id}>
          <CatalystRadioGroup.Radio className="theme-card-radio" value={theme.id}>
            <CatalystRadioGroup.Indicator />
          </CatalystRadioGroup.Radio>
          <span aria-hidden="true" className="theme-card-palette">
            {theme.swatches.map((swatch) => (
              <span key={swatch} style={{ backgroundColor: swatch }} />
            ))}
          </span>
          <strong>{theme.label}</strong>
          <small>{theme.summary}</small>
        </label>
      ))}
    </CatalystRadioGroup.Root>
  );
}
