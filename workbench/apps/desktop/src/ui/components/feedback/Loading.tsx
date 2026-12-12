// Shared, theme-aware loading primitives for the desktop app.
// One vocabulary for every "please wait" surface so loading never renders as a
// lonely line of black text: a soft brand ring for pages/regions, an inline
// spinner for buttons/status lines, and shimmer skeletons for list/content areas.
// All colours come from --cw-* tokens (light + dark); motion degrades to static
// under prefers-reduced-motion via loading.css.

import type { CSSProperties, ReactNode } from "react";

import "./Loading.css";

/** A small circular ring spinner that inherits `currentColor`. */
export function CwSpinner({
  className,
  size = 20,
}: {
  className?: string;
  size?: number;
}) {
  return (
    <span
      aria-hidden="true"
      className={`cw-spinner${className ? ` ${className}` : ""}`}
      style={{ "--cw-spinner-size": `${size}px` } as CSSProperties}
    />
  );
}

type LoadingVariant = "page" | "region" | "inline";

/**
 * Friendly waiting state with an accessible live label.
 * - `page`   full-height, centred brand ring — first screens / whole features.
 * - `region` centred ring for a panel or content column.
 * - `inline` compact row (spinner + text) for status lines and toolbars.
 */
export function LoadingView({
  className,
  detail,
  label,
  variant = "region",
}: {
  className?: string;
  detail?: ReactNode;
  label: ReactNode;
  variant?: LoadingVariant;
}) {
  const spinnerSize = variant === "inline" ? 14 : variant === "page" ? 26 : 22;
  return (
    <div
      aria-live="polite"
      className={`cw-loading cw-loading--${variant}${className ? ` ${className}` : ""}`}
      role="status"
    >
      <span className="cw-loading-orb">
        <CwSpinner size={spinnerSize} />
      </span>
      <span className="cw-loading-copy">
        <span className="cw-loading-label">{label}</span>
        {detail ? <span className="cw-loading-detail">{detail}</span> : null}
      </span>
    </div>
  );
}

/** A single shimmer placeholder block. */
export function Skeleton({
  className,
  height,
  radius,
  style,
  width,
}: {
  className?: string;
  height?: number | string;
  radius?: number | string;
  style?: CSSProperties;
  width?: number | string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`cw-skeleton${className ? ` ${className}` : ""}`}
      style={{
        width: width ?? "100%",
        height: height ?? 12,
        borderRadius: radius,
        ...style,
      }}
    />
  );
}

/**
 * A shimmer list placeholder: `rows` faux rows, each a title + meta line.
 * Drops into any list/feed column while the real data loads.
 */
export function SkeletonList({
  className,
  label = "正在加载…",
  rows = 5,
}: {
  className?: string;
  label?: ReactNode;
  rows?: number;
}) {
  return (
    <div
      aria-busy="true"
      aria-label={typeof label === "string" ? label : undefined}
      className={`cw-skeleton-list${className ? ` ${className}` : ""}`}
      role="status"
    >
      {Array.from({ length: rows }, (_, index) => (
        <div className="cw-skeleton-row" key={index}>
          <Skeleton className="cw-skeleton-row-title" height={13} width={`${72 - (index % 3) * 12}%`} />
          <Skeleton className="cw-skeleton-row-meta" height={10} width={`${44 - (index % 4) * 6}%`} />
        </div>
      ))}
    </div>
  );
}
