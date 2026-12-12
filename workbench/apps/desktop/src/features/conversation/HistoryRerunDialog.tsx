import { useRef, useState } from "react";

import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";

export function HistoryRerunDialog({
  initialPrompt,
  mode,
  onCancel,
  onSubmit,
}: {
  initialPrompt: string;
  mode: "edit" | "rerun";
  onCancel: () => void;
  onSubmit: (prompt: string) => void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const textboxRef = useRef<HTMLTextAreaElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  const submit = () => {
    if (prompt.trim()) onSubmit(prompt);
  };
  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="history-rerun-backdrop">
          <CatalystDialog.Popup
            className="history-rerun-dialog"
            initialFocus={mode === "edit" ? textboxRef : confirmRef}
          >
            <CatalystDialog.Title>
              {mode === "edit" ? "编辑并重新执行" : "从此处重新执行"}
            </CatalystDialog.Title>
            <CatalystDialog.Description>
              将在新对话中从此处继续，原对话不会改变
            </CatalystDialog.Description>
            {mode === "edit" ? (
              <label>
                <span>消息内容</span>
                <textarea
                  aria-label="消息内容"
                  onChange={(event) => setPrompt(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      submit();
                    }
                  }}
                  ref={textboxRef}
                  value={prompt}
                />
              </label>
            ) : null}
            <div className="history-rerun-dialog-actions">
              <button onClick={onCancel} type="button">取消</button>
              <button disabled={!prompt.trim()} onClick={submit} ref={confirmRef} type="button">
                {mode === "edit" ? "创建副本并执行" : "确认重新执行"}
              </button>
            </div>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}
