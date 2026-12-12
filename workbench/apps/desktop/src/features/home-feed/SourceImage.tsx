import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { sourceImages, coverColor, type FeedEvent } from "./feed-model";

/** Original photographs with a stable solid-color card background when none are available. */
export function SourceImage({ event, detail = false, eager = false, paused = false, compact = false }: { event: FeedEvent; detail?: boolean; eager?: boolean; paused?: boolean; compact?: boolean }) {
  const imageRef=useRef<HTMLImageElement>(null);
  const [inView,setInView]=useState(eager);
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  const [index, setIndex] = useState(0);
  const [stopped, setStopped] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  const images = sourceImages(event).filter(source => !failed.has(source.url));
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const change = () => setReducedMotion(media?.matches ?? false);
    media?.addEventListener("change", change);
    return () => media?.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    if (!inView || paused || stopped || interacting || reducedMotion || images.length < 2) return;
    const timer = setInterval(() => { if (document.visibilityState !== "hidden") setIndex(value => (value + 1) % images.length); }, 8000);
    return () => clearInterval(timer);
  }, [inView, paused, stopped, interacting, reducedMotion, images.length]);
  const position = index % Math.max(1, images.length);
  const source = images[position];
  useEffect(()=>{const target=imageRef.current;if(!target||typeof IntersectionObserver==="undefined")return;const observer=new IntersectionObserver(entries=>setInView(entries.some(e=>e.isIntersecting)),{rootMargin:"100px"});observer.observe(target);return()=>observer.disconnect();},[event.id,source?.url]);

  if (!source) return detail ? null : <span className="home-source-background" style={{ backgroundColor: coverColor(event.category) }} aria-hidden="true" />;
  const image = <img ref={imageRef} key={source.url} src={source.url} alt={detail ? `${source.sourceName}原文配图` : ""} loading={eager ? "eager" : "lazy"} decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(previous => new Set([...previous, source.url]))} />;
  const move = (delta: number) => { setStopped(true); setIndex(value => (value + delta + images.length) % images.length); };
  const controls = !compact && images.length > 1 ? <div className="home-photo-controls" role="group" aria-label="原文配图轮播">
    <button type="button" onClick={() => move(-1)} aria-label="上一张配图"><ChevronLeft size={13} /></button>
    <span aria-label={`第 ${position + 1} 张，共 ${images.length} 张`}>{position + 1}/{images.length}</span>
    <button type="button" onClick={() => move(1)} aria-label="下一张配图"><ChevronRight size={13} /></button>
    {!reducedMotion && !paused ? <button type="button" onClick={() => setStopped(value => !value)} aria-label={stopped ? "播放配图轮播" : "暂停配图轮播"}>{stopped ? <Play size={12} /> : <Pause size={12} />}</button> : null}
  </div> : null;
  return detail ? <figure className="home-detail-cover" onMouseEnter={() => setInteracting(true)} onMouseLeave={() => setInteracting(false)} onFocusCapture={() => setInteracting(true)} onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setInteracting(false); }}><div className="home-detail-photo">{image}{controls}</div><figcaption>原文配图 · {source.sourceName}</figcaption></figure> : <>{image}{!compact && <span className="home-event-credit">{source.sourceName} · 原图</span>}{controls}</>;
}
