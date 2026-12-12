import { Select } from "@base-ui/react/select";
import { ChevronDown } from "lucide-react";

import "./catalyst-select.css";

export interface CatalystSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface CatalystSelectProps {
  ariaLabel: string;
  disabled?: boolean;
  onValueChange: (value: string) => void;
  options: readonly CatalystSelectOption[];
  value: string;
}

export function CatalystSelect({
  ariaLabel,
  disabled = false,
  onValueChange,
  options,
  value,
}: CatalystSelectProps) {
  const placeholder = options.find((option) => option.value === "")?.label ?? "请选择";

  return (
    <div className="catalyst-select">
      <Select.Root
        disabled={disabled}
        items={options}
        modal={false}
        onValueChange={(nextValue) => {
          if (nextValue !== null) onValueChange(nextValue);
        }}
        value={value}
      >
        <Select.Trigger aria-label={ariaLabel} className="catalyst-ui-select-trigger">
          <Select.Value placeholder={placeholder} />
          <ChevronDown aria-hidden="true" size={14} />
        </Select.Trigger>
        <Select.Portal>
          <Select.Positioner
            align="start"
            alignItemWithTrigger={false}
            className="catalyst-ui-select-positioner"
            sideOffset={5}
          >
            <Select.Popup className="catalyst-ui-select-popover">
              <Select.List aria-label={ariaLabel} className="catalyst-ui-select-listbox">
                {options.map((option) => (
                  <Select.Item
                    className="catalyst-ui-select-option"
                    disabled={option.disabled}
                    key={option.value}
                    label={option.label}
                    value={option.value}
                  >
                    <Select.ItemText>{option.label}</Select.ItemText>
                  </Select.Item>
                ))}
              </Select.List>
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </Select.Root>
    </div>
  );
}
