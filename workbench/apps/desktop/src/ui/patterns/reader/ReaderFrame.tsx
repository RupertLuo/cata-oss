import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";

import "./ReaderFrame.css";

/** Shared reader chrome; article state and native/offline content remain with each channel. */
export function ReaderFrame({
  actions,
  backLabel,
  children,
  label,
  notice,
  onBack,
  title,
  variant,
}: {
  actions: ReactNode;
  backLabel: string;
  children: ReactNode;
  label: string;
  notice?: ReactNode;
  onBack(): void;
  title: ReactNode;
  variant: "rss" | "wechat";
}) {
  return (
    <section aria-label={label} className={`${variant}-embedded-reader`}>
      <header className={`${variant}-reader-toolbar`}>
        <button
          aria-label={backLabel}
          className={variant === "wechat" ? "wechat-reader-back" : undefined}
          onClick={onBack}
          type="button"
        >
          <ArrowLeft aria-hidden="true" size={17} />
          返回
        </button>
        {title}
        {actions}
      </header>
      {notice}
      <div className={`${variant}-reader-body`}>{children}</div>
    </section>
  );
}
