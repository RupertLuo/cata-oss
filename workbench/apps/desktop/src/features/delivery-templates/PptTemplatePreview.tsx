// Boundary: shared on-demand PPT template thumbnail; its image never supplies template identity or authorization.

import { Presentation } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export function PptTemplatePreview({
  loadPreview,
  ready,
  templateId,
  version,
}: {
  loadPreview?: (templateId: string) => Promise<Blob>;
  ready: boolean;
  templateId: string;
  version?: string;
}) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const previewRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined" || !previewRef.current)
      return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setVisible(Boolean(entry?.isIntersecting));
      },
      { rootMargin: "160px" },
    );
    observer.observe(previewRef.current);
    return () => observer.disconnect();
  }, [templateId]);

  useEffect(() => {
    let current = true;
    let objectUrl: string | null = null;
    setPreviewUrl(null);
    if (visible && ready && loadPreview) {
      void loadPreview(templateId)
        .then((preview) => {
          if (preview.type !== "image/svg+xml" || preview.size === 0) return;
          const nextUrl = URL.createObjectURL(preview);
          if (!current) {
            URL.revokeObjectURL(nextUrl);
            return;
          }
          objectUrl = nextUrl;
          setPreviewUrl(nextUrl);
        })
        .catch((error) => {
          // error-policy: best-effort unavailable template previews retain the usable PPTX fallback
          recordBestEffortFailure("ppt-pro.template.preview", error);
        });
    }
    return () => {
      current = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [loadPreview, ready, templateId, version, visible]);

  return (
    <span className="ppt-pro-template-preview" ref={previewRef}>
      {previewUrl ? (
        <img
          alt=""
          onError={() => {
            URL.revokeObjectURL(previewUrl);
            setPreviewUrl(null);
          }}
          src={previewUrl}
        />
      ) : (
        <span className="ppt-pro-personal-template-mark">
          <Presentation aria-hidden="true" size={25} />
          <small aria-hidden="true">PPTX</small>
        </span>
      )}
    </span>
  );
}
