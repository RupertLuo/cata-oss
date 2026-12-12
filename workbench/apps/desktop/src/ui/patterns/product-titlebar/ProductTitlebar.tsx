import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";

import "./ProductTitlebar.css";

export interface ProductTitlebarProps {
  "aria-label": string;
  children?: ReactNode;
  className?: string;
  onBack?: () => void;
  title: ReactNode;
  titlebarLeading?: ReactNode;
}

export function ProductTitlebar({
  "aria-label": ariaLabel,
  children,
  className,
  onBack,
  title,
  titlebarLeading,
}: ProductTitlebarProps) {
  return (
    <header
      aria-label={ariaLabel}
      className={`product-titlebar${className ? ` ${className}` : ""}`}
    >
      {titlebarLeading}
      {onBack ? (
        <button
          aria-label="返回上一页"
          className="product-back-button"
          onClick={onBack}
          type="button"
        >
          <ArrowLeft aria-hidden="true" size={17} />
        </button>
      ) : null}
      <h1>{title}</h1>
      {children}
    </header>
  );
}
