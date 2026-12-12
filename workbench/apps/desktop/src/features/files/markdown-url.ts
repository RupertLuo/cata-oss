import { defaultUrlTransform } from "react-markdown";
import { localFilePathFromHref } from "./file-link";

/** Preserve local citations, including Windows drive letters rejected as URL schemes. */
export function markdownUrlTransform(url: string): string {
  return localFilePathFromHref(url) ? url : defaultUrlTransform(url);
}
