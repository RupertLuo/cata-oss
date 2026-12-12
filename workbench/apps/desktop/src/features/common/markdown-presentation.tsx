import type { ComponentProps } from "react";
import type ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "./markdown-presentation.css";

// Shared parsing policy; callers keep their own images, code blocks and link actions.
export const documentRemarkPlugins: NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
> = [remarkGfm, [remarkMath, { singleDollarTextMath: false }]];
export const documentRehypePlugins = [rehypeKatex];

export function MarkdownTable({
  node: _node,
  ...props
}: ComponentProps<"table"> & { node?: unknown }) {
  return (
    <div className="markdown-table-shell">
      <table {...props} />
    </div>
  );
}
