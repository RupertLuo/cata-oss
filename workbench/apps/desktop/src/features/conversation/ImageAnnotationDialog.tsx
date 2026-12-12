import {
  ArrowUpRight,
  Brush,
  Eraser,
  Redo2,
  Square,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from "react";
import { recordFailure } from "../../platform/error-diagnostics";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import "./ImageAnnotationDialog.css";

export interface ImageAnnotationDraft {
  file: File;
  prompt: string;
}

type AnnotationTool = "brush" | "rectangle" | "arrow" | "eraser";
type Point = { x: number; y: number };

const TOOLS: Array<{ icon: typeof Brush; id: AnnotationTool; label: string }> = [
  { icon: Brush, id: "brush", label: "涂鸦" },
  { icon: Square, id: "rectangle", label: "线框" },
  { icon: ArrowUpRight, id: "arrow", label: "箭头" },
  { icon: Eraser, id: "eraser", label: "橡皮" },
];
const OPERATIONS = ["增加", "删除", "替换", "修改"] as const;
const OPERATION_PROMPTS: Record<(typeof OPERATIONS)[number], string> = {
  增加: "在标注位置增加内容，其他内容都不要改变",
  删除: "删除标注位置中的内容，其他内容都不要改变",
  替换: "把标注位置中的内容替换掉，其他内容都不要改变",
  修改: "修改标注位置中的内容，其他内容都不要改变",
};
const COLORS = ["#ef4444", "#3b82f6", "#22c55e", "#f59e0b"] as const;

export function ImageAnnotationDialog({
  name,
  onApply,
  onClose,
  source,
}: {
  name: string;
  onApply: (draft: ImageAnnotationDraft) => Promise<void> | void;
  onClose: () => void;
  source: string;
}) {
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const undoStack = useRef<ImageData[]>([]);
  const redoStack = useRef<ImageData[]>([]);
  const gesture = useRef<{ snapshot: ImageData; start: Point } | null>(null);
  const [tool, setTool] = useState<AnnotationTool>("brush");
  const [color, setColor] = useState<(typeof COLORS)[number]>(COLORS[0]);
  const [operation, setOperation] = useState<(typeof OPERATIONS)[number]>("替换");
  const [prompt, setPrompt] = useState(OPERATION_PROMPTS.替换);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);

  const initializeCanvas = () => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image) return;
    canvas.width = image.naturalWidth || 1536;
    canvas.height = image.naturalHeight || 1024;
    undoStack.current = [];
    redoStack.current = [];
  };

  const context = () => canvasRef.current?.getContext("2d") ?? null;
  const snapshot = () => {
    const canvas = canvasRef.current;
    const drawing = context();
    return canvas && drawing ? drawing.getImageData(0, 0, canvas.width, canvas.height) : null;
  };
  const remember = () => {
    const current = snapshot();
    if (!current) return;
    undoStack.current.push(current);
    if (undoStack.current.length > 20) undoStack.current.shift();
    redoStack.current = [];
  };
  const point = (event: ReactPointerEvent<HTMLCanvasElement>): Point => {
    const canvas = event.currentTarget;
    const bounds = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) * (canvas.width / Math.max(bounds.width, 1)),
      y: (event.clientY - bounds.top) * (canvas.height / Math.max(bounds.height, 1)),
    };
  };
  const prepareStroke = (drawing: CanvasRenderingContext2D) => {
    drawing.lineCap = "round";
    drawing.lineJoin = "round";
    drawing.strokeStyle = color;
    drawing.lineWidth = tool === "eraser" ? 42 : 12;
    drawing.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
  };
  const drawArrow = (drawing: CanvasRenderingContext2D, from: Point, to: Point) => {
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const head = 30;
    drawing.beginPath();
    drawing.moveTo(from.x, from.y);
    drawing.lineTo(to.x, to.y);
    drawing.moveTo(to.x, to.y);
    drawing.lineTo(
      to.x - head * Math.cos(angle - Math.PI / 6),
      to.y - head * Math.sin(angle - Math.PI / 6),
    );
    drawing.moveTo(to.x, to.y);
    drawing.lineTo(
      to.x - head * Math.cos(angle + Math.PI / 6),
      to.y - head * Math.sin(angle + Math.PI / 6),
    );
    drawing.stroke();
  };
  const begin = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drawing = context();
    const current = snapshot();
    if (!drawing || !current) return;
    remember();
    const start = point(event);
    gesture.current = { snapshot: current, start };
    prepareStroke(drawing);
    drawing.beginPath();
    drawing.moveTo(start.x, start.y);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const active = gesture.current;
    const drawing = context();
    if (!active || !drawing) return;
    const current = point(event);
    if (tool === "brush" || tool === "eraser") {
      drawing.lineTo(current.x, current.y);
      drawing.stroke();
      return;
    }
    drawing.putImageData(active.snapshot, 0, 0);
    prepareStroke(drawing);
    if (tool === "rectangle") {
      drawing.strokeRect(
        active.start.x,
        active.start.y,
        current.x - active.start.x,
        current.y - active.start.y,
      );
    } else {
      drawArrow(drawing, active.start, current);
    }
  };
  const end = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    gesture.current = null;
    const drawing = context();
    if (drawing) drawing.globalCompositeOperation = "source-over";
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  const restore = (from: ImageData[], to: ImageData[]) => {
    const drawing = context();
    const current = snapshot();
    const next = from.pop();
    if (!drawing || !current || !next) return;
    to.push(current);
    drawing.putImageData(next, 0, 0);
  };
  const clear = () => {
    const canvas = canvasRef.current;
    const drawing = context();
    if (!canvas || !drawing) return;
    remember();
    drawing.clearRect(0, 0, canvas.width, canvas.height);
  };
  const apply = async () => {
    const value = prompt.trim();
    const annotation = canvasRef.current;
    const image = imageRef.current;
    if (!value || !annotation || !image || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const flattened = document.createElement("canvas");
      flattened.width = annotation.width;
      flattened.height = annotation.height;
      const drawing = flattened.getContext("2d");
      if (!drawing) throw new Error("canvas_unavailable");
      drawing.drawImage(image, 0, 0, flattened.width, flattened.height);
      drawing.drawImage(annotation, 0, 0);
      const blob = await canvasJpegBlob(flattened);
      const base = name.replace(/\.[^.]+$/, "") || "generated-image";
      await onApply({
        file: new File([blob], `${base}-annotated.jpg`, { type: "image/jpeg" }),
        prompt: value,
      });
    } catch (error) {
      recordFailure("image.annotation.apply", error);
      setFailure(toAppFailure(error, {
        status: null,
        code: "image_annotation_failed",
        message: "无法准备标注图片，请重试。",
        action: null,
        retryable: true,
        diagnostic: null,
      }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="image-annotation-backdrop">
          <CatalystDialog.Popup
            aria-label="图片交互编辑器"
            className="image-annotation-dialog"
            initialFocus={closeRef}
          >
        <header>
          <span><strong>标注局部编辑</strong><small>用箭头、线框或涂鸦指出修改位置</small></span>
          <div>
            <button aria-label="撤销" onClick={() => restore(undoStack.current, redoStack.current)} type="button"><Undo2 size={16} /></button>
            <button aria-label="重做" onClick={() => restore(redoStack.current, undoStack.current)} type="button"><Redo2 size={16} /></button>
            <button aria-label="清除标注" onClick={clear} type="button"><Trash2 size={16} /></button>
            <button
              aria-label="关闭交互编辑器"
              disabled={busy}
              onClick={onClose}
              ref={closeRef}
              type="button"
            >
              <X size={17} />
            </button>
          </div>
        </header>
        <div className="image-annotation-body">
          <nav aria-label="标注工具" className="image-annotation-tools">
            {TOOLS.map(({ icon: Icon, id, label }) => (
              <button aria-label={label} aria-pressed={tool === id} key={id} onClick={() => setTool(id)} type="button">
                <Icon size={18} /><small>{label}</small>
              </button>
            ))}
          </nav>
          <div className="image-annotation-stage">
            <div className="image-annotation-canvas-wrap">
              <img alt="待编辑的生成图片" onLoad={initializeCanvas} ref={imageRef} src={source} />
              <canvas
                aria-label="图片标注画布"
                onPointerCancel={end}
                onPointerDown={begin}
                onPointerMove={move}
                onPointerUp={end}
                ref={canvasRef}
              />
            </div>
          </div>
          <aside className="image-annotation-options">
            <h3>编辑操作</h3>
            <div className="image-annotation-operation-grid">
              {OPERATIONS.map((item) => (
                <button
                  aria-pressed={operation === item}
                  key={item}
                  onClick={() => {
                    setOperation(item);
                    setPrompt(OPERATION_PROMPTS[item]);
                  }}
                  type="button"
                >
                  {item}
                </button>
              ))}
            </div>
            <h3>标注颜色</h3>
            <div className="image-annotation-colors">
              {COLORS.map((item) => (
                <button
                  aria-label={`${item} 标注颜色`}
                  aria-pressed={color === item}
                  key={item}
                  onClick={() => setColor(item)}
                  style={{ backgroundColor: item }}
                  type="button"
                />
              ))}
            </div>
            <p>不同颜色可对应不同要求。标注会与原图合成为一张新的参考图。</p>
          </aside>
        </div>
        <footer>
          <label>
            <span>局部编辑要求</span>
            <textarea aria-label="局部编辑要求" onChange={(event) => setPrompt(event.target.value)} value={prompt} />
          </label>
          <button disabled={busy || !prompt.trim()} onClick={() => void apply()} type="button">
            {busy ? "正在准备…" : "使用标注继续编辑"}
          </button>
          {failure ? (
            <ErrorNotice compact context="图片标注应用失败" failure={failure} />
          ) : null}
        </footer>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}

function canvasJpegBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error("canvas_blob_failed")),
      "image/jpeg",
      0.9,
    );
  });
}
