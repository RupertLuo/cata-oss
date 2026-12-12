import React from "react";

import "./GlassIcons.css";

export interface GlassIconsItem {
  active?: boolean;
  icon: React.ReactElement;
  color: string;
  label: string;
  customClass?: string;
  buttonProps?: Omit<
    React.ComponentPropsWithRef<"button">,
    "children" | "className" | "type"
  >;
}

export interface GlassIconsProps {
  items: GlassIconsItem[];
  className?: string;
  showLabels?: boolean;
  size?: number;
}

const gradientMapping: Record<string, string> = {
  blue: "linear-gradient(hsl(223, 90%, 50%), hsl(208, 90%, 50%))",
  purple: "linear-gradient(hsl(283, 90%, 50%), hsl(268, 90%, 50%))",
  red: "linear-gradient(hsl(3, 90%, 50%), hsl(348, 90%, 50%))",
  indigo: "linear-gradient(hsl(253, 90%, 50%), hsl(238, 90%, 50%))",
  orange: "linear-gradient(hsl(43, 90%, 50%), hsl(28, 90%, 50%))",
  green: "linear-gradient(hsl(123, 90%, 40%), hsl(108, 90%, 40%))",
  neutral: "linear-gradient(145deg, var(--cw-surface-subtle, #f7f7f6), var(--cw-surface-muted, #ececeb))",
  contrast: "linear-gradient(145deg, color-mix(in srgb, var(--cw-accent) 72%, var(--cw-surface)), color-mix(in srgb, var(--cw-accent) 84%, var(--cw-surface)))",
};

export function GlassIcons({
  items,
  className,
  showLabels = true,
  size,
}: GlassIconsProps) {
  const getBackgroundStyle = (color: string): React.CSSProperties => {
    if (gradientMapping[color]) {
      return { background: gradientMapping[color] };
    }
    return { background: color };
  };

  return (
    <div className={`catalyst-glass-icons ${className || ""}`}>
      {items.map((item, index) => {
        const { style: buttonStyle, ...buttonProps } = item.buttonProps ?? {};
        return (
          <button
            {...buttonProps}
            aria-label={item.label}
            className={`catalyst-glass-icon${item.active ? " is-active" : ""} ${item.customClass || ""}`}
            key={index}
            style={{
              ...buttonStyle,
              ...(size === undefined ? {} : { fontSize: `${size / 4.5}px` }),
            }}
            type="button"
          >
            <span
              className="catalyst-glass-icon__back"
              style={getBackgroundStyle(item.color)}
            />
            <span className="catalyst-glass-icon__front">
              <span aria-hidden="true" className="catalyst-glass-icon__icon">
                {item.icon}
              </span>
            </span>
            {showLabels ? (
              <span className="catalyst-glass-icon__label">{item.label}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export default GlassIcons;
