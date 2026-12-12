// Boundary: Workbench Renderer sign-in ambient background. A dependency-free parallax
// starfield (Canvas 2D) rendered behind the AccountGate spotlight card. Tinted per theme so
// it reads in both catalyst (light) and catalyst-dark. No external deps — DPR-aware Canvas 2D.

import { useEffect, useRef } from "react";

/** Size the canvas backing store to its parent (DPR-aware) and keep it in sync. */
function attachCanvasSize(canvas: HTMLCanvasElement): () => void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const resize = () => {
    const parent = canvas.parentElement;
    const w = parent?.clientWidth ?? window.innerWidth;
    const h = parent?.clientHeight ?? window.innerHeight;
    canvas.width = Math.max(1, Math.floor(w * dpr));
    canvas.height = Math.max(1, Math.floor(h * dpr));
  };
  resize();
  const observer = new ResizeObserver(resize);
  if (canvas.parentElement) observer.observe(canvas.parentElement);
  window.addEventListener("resize", resize);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", resize);
  };
}

type Star = { x: number; y: number; z: number; r: number; tw: number };

/** Particles: parallax starfield with gentle drift + twinkle (Canvas 2D). */
export function ParticlesBackground({ dark }: { dark: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const detachSize = attachCanvasSize(canvas);
    let raf = 0;
    const start = performance.now();
    const count = 150;
    const stars: Star[] = Array.from({ length: count }, () => ({
      x: Math.random(),
      y: Math.random(),
      z: Math.random(),
      r: Math.random() * 1.6 + 0.3,
      tw: Math.random() * Math.PI * 2,
    }));
    const tint = dark ? "255, 255, 255" : "60, 80, 160";

    const render = (now: number) => {
      const t = reduceMotion ? 0 : (now - start) / 1000;
      const { width: W, height: H } = canvas;
      ctx.clearRect(0, 0, W, H);
      for (const s of stars) {
        const drift = (t * (0.006 + s.z * 0.02)) % 1;
        const x = ((s.x + drift) % 1) * W;
        const y = s.y * H + Math.sin(t * 0.2 + s.tw) * 6;
        const twinkle = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(t * 1.4 + s.tw));
        const alpha = (dark ? 0.85 : 0.5) * twinkle * (0.4 + s.z * 0.6);
        ctx.beginPath();
        ctx.arc(x, y, s.r * (0.6 + s.z), 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${tint}, ${alpha})`;
        ctx.fill();
      }
      // When reduced motion is requested, paint a single static frame and stop.
      if (reduceMotion) return;
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(raf);
      detachSize();
    };
  }, [dark]);

  return (
    <div aria-hidden className="account-bg">
      <canvas ref={ref} />
    </div>
  );
}
