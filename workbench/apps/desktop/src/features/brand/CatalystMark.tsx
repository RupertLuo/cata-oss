const catalystMarkUrl = new URL("../../../build/icon.png", import.meta.url).href;

export function CatalystMark({ className }: { className?: string }) {
  return (
    <img
      aria-hidden="true"
      className={["cata-brand-icon", className].filter(Boolean).join(" ")}
      data-catalyst-mark=""
      src={catalystMarkUrl}
    />
  );
}
import "./brand.css";
