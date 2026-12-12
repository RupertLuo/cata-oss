import { useCallback, useEffect, useRef, useState } from "react";
import { recordBestEffortFailure } from "../../../platform/error-diagnostics";

export function WechatAccountAvatar({
  available,
  discoverMissing = false,
  load,
  nickname,
  resourceKey,
}: {
  available: boolean;
  discoverMissing?: boolean;
  load: (resourceKey: string) => Promise<string>;
  nickname: string;
  resourceKey: string;
}) {
  const nodeRef = useRef<HTMLElement | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const shouldLoad = available || discoverMissing;
  const attachNode = useCallback((node: HTMLElement | null) => {
    nodeRef.current = node;
  }, []);

  useEffect(() => {
    if (!shouldLoad || visible || typeof IntersectionObserver === "undefined") return;
    const node = nodeRef.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: "200px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [shouldLoad, visible]);

  useEffect(() => {
    if (!shouldLoad || !visible) {
      setSource(null);
      return;
    }
    let disposed = false;
    setSource(null);
    void load(resourceKey).then((nextSource) => {
      if (disposed) return;
      setSource(nextSource);
    }).catch((error) => {
      // error-policy: best-effort avatar loading falls back to the account initials placeholder
      recordBestEffortFailure("wechat.avatar.load", error);
      if (!disposed) setSource(null);
    });
    return () => {
      disposed = true;
    };
  }, [load, resourceKey, shouldLoad, visible]);

  return source
    ? <img alt="" className="wechat-account-avatar" ref={attachNode} src={source} />
    : (
        <span
          aria-hidden="true"
          className="wechat-account-avatar is-placeholder"
          ref={attachNode}
        >
          {nickname.slice(0, 1)}
        </span>
      );
}
