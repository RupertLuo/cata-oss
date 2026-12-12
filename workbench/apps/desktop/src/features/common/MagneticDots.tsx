// Boundary: Workbench Renderer presentation only; owns no Thread state.
// Companion styles live with the shared feedback primitives, so every waiting
// surface keeps one vocabulary.

import { motion, useReducedMotion } from "motion/react";
import { useId, type CSSProperties } from "react";

/**
 * 两颗"磁性"圆点:反向往复运动,靠拢时被 gooey 滤镜融成一颗、分开时再撕断。
 *
 * 颜色取 `currentColor`,深浅色由调用处的文字色决定,组件本身不认主题。
 * `label` 给出时会挂到根节点上(和侧栏未读点同一种写法),不给则整体对无障碍隐藏。
 */
export function MagneticDots({
  className,
  dotSize = 6,
  gap = 2,
  label,
  travel = 3,
}: {
  className?: string;
  dotSize?: number;
  gap?: number;
  label?: string;
  travel?: number;
}) {
  // Each instance owns its filter: several rows can animate at once without
  // colliding on one element id. React's generated ids carry separators that
  // have no business inside url(#…), so keep only word characters.
  const filterId = `cw-goo-${useId().replace(/[^\w-]/g, "")}`;
  const reducedMotion = useReducedMotion();
  const dot: CSSProperties = { width: dotSize, height: dotSize };
  const transition = { duration: 1.5, ease: "easeInOut", repeat: Infinity } as const;
  return (
    <span
      aria-hidden={label ? undefined : "true"}
      aria-label={label}
      className={`cw-magnetic-dots${className ? ` ${className}` : ""}`}
      style={{ filter: `url(#${filterId})`, gap: `${gap}px` }}
      title={label}
    >
      <svg aria-hidden="true" className="cw-magnetic-dots-defs" focusable="false">
        <defs>
          {/* Blur, then push alpha through a hard threshold: overlapping halos
              fuse into one silhouette while separated dots stay crisp. The
              blur tracks dotSize so the shape survives at any size. */}
          <filter height="200%" id={filterId} width="200%" x="-50%" y="-50%">
            <feGaussianBlur in="SourceGraphic" result="blur" stdDeviation={dotSize / 8} />
            <feColorMatrix
              in="blur"
              mode="matrix"
              result="goo"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 15 -7"
            />
            <feComposite in="SourceGraphic" in2="goo" operator="atop" />
          </filter>
        </defs>
      </svg>
      <motion.span
        animate={reducedMotion ? undefined : { x: [0, travel, 0] }}
        style={dot}
        transition={transition}
      />
      <motion.span
        animate={reducedMotion ? undefined : { x: [0, -travel, 0] }}
        style={dot}
        transition={transition}
      />
    </span>
  );
}
