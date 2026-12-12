import { Tabs } from "@base-ui/react/tabs";

import "./CatalystTabs.css";

type RootProps<T extends string> = Omit<Tabs.Root.Props, "onValueChange" | "value"> & {
  onValueChange(value: T): void;
  value: T;
};

function Root<T extends string>({
  onValueChange,
  ...props
}: RootProps<T>) {
  return (
    <Tabs.Root
      {...props}
      data-catalyst-tabs-root=""
      onValueChange={(value) => onValueChange(value as T)}
    />
  );
}

function List({
  activateOnFocus,
  onKeyDownCapture,
  ...props
}: Tabs.List.Props) {
  return (
    <Tabs.List
      {...props}
      activateOnFocus={activateOnFocus}
      data-catalyst-tabs-list=""
      onKeyDownCapture={(event) => {
        onKeyDownCapture?.(event);
        if (event.defaultPrevented) return;
        const target = event.target;
        if (!(target instanceof HTMLElement) || target.getAttribute("role") !== "tab") return;
        const orientation = event.currentTarget.closest("[data-catalyst-tabs-root]")
          ?.getAttribute("data-orientation") ?? "horizontal";
        const previousKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
        const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
        if (![previousKey, nextKey, "Home", "End"].includes(event.key)) return;
        const tabs = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            '[role="tab"]:not([aria-disabled="true"])',
          ),
        );
        const current = tabs.indexOf(target);
        if (current < 0 || tabs.length === 0) return;
        const next = event.key === "Home"
          ? tabs[0]
          : event.key === "End"
            ? tabs.at(-1)
            : event.key === nextKey
              ? tabs[(current + 1) % tabs.length]
              : tabs[(current - 1 + tabs.length) % tabs.length];
        event.preventDefault();
        event.stopPropagation();
        next?.focus();
        if (activateOnFocus) next?.click();
      }}
    />
  );
}

function Tab({
  onKeyDown,
  ...props
}: Tabs.Tab.Props) {
  return (
    <Tabs.Tab
      {...props}
      data-catalyst-tab=""
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (!event.defaultPrevented && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          event.currentTarget.click();
        }
      }}
    />
  );
}

function Panel(props: Tabs.Panel.Props) {
  return <Tabs.Panel {...props} data-catalyst-tabs-panel="" />;
}

function Indicator(props: Tabs.Indicator.Props) {
  return (
    <Tabs.Indicator
      {...props}
      data-catalyst-tabs-indicator=""
      renderBeforeHydration
    />
  );
}

export const CatalystTabs = {
  ...Tabs,
  Indicator,
  List,
  Panel,
  Root,
  Tab,
};
