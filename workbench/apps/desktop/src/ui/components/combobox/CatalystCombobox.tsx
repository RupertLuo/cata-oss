import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronDown, Search } from "lucide-react";
import { useRef } from "react";

import "./catalyst-combobox.css";

export interface CatalystComboboxOption {
  value: string;
  label: string;
  searchText?: string;
  disabled?: boolean;
}

export interface CatalystComboboxProps {
  value: string | null;
  onValueChange: (value: string | null) => void;
  options: readonly CatalystComboboxOption[];
  ariaLabel: string;
  placeholder?: string;
  emptyText: string;
  disabled?: boolean;
  clearOnReselect?: boolean;
}

function CatalystComboboxField({
  ariaLabel,
  clearOnReselect = false,
  disabled = false,
  emptyText,
  onValueChange,
  options,
  placeholder = "请选择",
  value,
}: CatalystComboboxProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const selected = options.find((option) => option.value === value) ?? null;

  return (
    <Combobox.Root
      autoHighlight
      filter={(option, query) => {
        const needle = query.trim().toLocaleLowerCase("zh-CN");
        return !needle || `${option.label} ${option.searchText ?? ""}`
          .toLocaleLowerCase("zh-CN")
          .includes(needle);
      }}
      isItemEqualToValue={(left, right) => left.value === right.value}
      items={options}
      modal={false}
      onValueChange={(option) => {
        const nextValue = option?.value ?? null;
        onValueChange(clearOnReselect && nextValue === value ? null : nextValue);
      }}
      value={selected}
    >
      <div className="catalyst-ui-combobox">
        <Combobox.Trigger
          aria-label={ariaLabel}
          className="catalyst-ui-combobox-trigger"
          disabled={disabled}
          ref={triggerRef}
        >
          <Combobox.Value placeholder={placeholder} />
          <ChevronDown aria-hidden="true" size={14} />
        </Combobox.Trigger>
        <Combobox.Portal>
          <Combobox.Positioner
            align="start"
            className="catalyst-ui-combobox-positioner"
            sideOffset={5}
          >
            <Combobox.Popup
              aria-label={ariaLabel}
              className="catalyst-ui-combobox-popup"
              finalFocus={triggerRef}
              initialFocus={searchRef}
            >
              <div className="catalyst-ui-combobox-search">
                <Search aria-hidden="true" size={14} />
                <Combobox.Input
                  aria-label={`搜索${ariaLabel}`}
                  ref={searchRef}
                  role="searchbox"
                />
              </div>
              <Combobox.Empty className="catalyst-ui-combobox-empty">
                {emptyText}
              </Combobox.Empty>
              <Combobox.List className="catalyst-ui-combobox-list">
                {(option: CatalystComboboxOption) => (
                  <Combobox.Item
                    className="catalyst-ui-combobox-option"
                    disabled={option.disabled}
                    key={option.value}
                    value={option}
                  >
                    <Combobox.ItemIndicator
                      className="catalyst-ui-combobox-indicator"
                      keepMounted
                    >
                      <Check aria-hidden="true" size={13} />
                    </Combobox.ItemIndicator>
                    <span>{option.label}</span>
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </div>
    </Combobox.Root>
  );
}

function CatalystComboboxRoot<
  Value,
  Multiple extends boolean | undefined = false,
>(props: Combobox.Root.Props<Value, Multiple>) {
  return <Combobox.Root {...props} modal={false} />;
}

export const CatalystCombobox = Object.assign(CatalystComboboxField, {
  Empty: Combobox.Empty,
  Input: Combobox.Input,
  Item: Combobox.Item,
  List: Combobox.List,
  Root: CatalystComboboxRoot,
});
