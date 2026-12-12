import { useEffect, useRef, useState } from "react";

import type { AppFailure } from "../../../local-backend/app-failure";
import { CatalystAlertDialog } from "../../../ui/components/dialog/CatalystAlertDialog";
import { CatalystDialog } from "../../../ui/components/dialog/CatalystDialog";
import { CatalystField } from "../../../ui/components/form/CatalystField";
import { CatalystInput } from "../../../ui/components/form/CatalystInput";
import { CatalystRadioGroup } from "../../../ui/components/form/CatalystRadioGroup";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { GROUP_COLOR_SLOT_COUNT } from "./group-preferences";

export function ConversationGroupDialog({
  groupTitle,
  initialColorSlot = 0,
  mode,
  onCancel,
  onCreate,
  onDelete,
  deleteMessage,
  deleteFailure,
  deletePending = false,
  deleteThreadCount = 0,
}: {
  groupTitle?: string;
  initialColorSlot?: number;
  mode: "create" | "delete";
  onCancel: () => void;
  onCreate?: (title: string, colorSlot: number) => Promise<unknown> | unknown;
  onDelete?: () => Promise<unknown> | unknown;
  deleteMessage?: string;
  deleteFailure?: AppFailure | null;
  deletePending?: boolean;
  deleteThreadCount?: number;
}) {
  const [title, setTitle] = useState("");
  const [colorSlot, setColorSlot] = useState(initialColorSlot);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTitle("");
    setColorSlot(initialColorSlot);
  }, [groupTitle, initialColorSlot, mode]);

  if (mode === "delete") {
    return (
      <CatalystAlertDialog.Root
        onOpenChange={(open) => {
          if (!open && !deletePending) onCancel();
        }}
        open
      >
        <CatalystAlertDialog.Portal>
          <CatalystAlertDialog.Viewport>
            <CatalystAlertDialog.Popup
              aria-label={`删除 ${groupTitle ?? "分组"}`}
              className="group-dialog"
              initialFocus={cancelRef}
            >
              <CatalystAlertDialog.Title className="catalyst-visually-hidden">
                删除 {groupTitle ?? "分组"}
              </CatalystAlertDialog.Title>
              <strong>删除分组</strong>
              <CatalystAlertDialog.Description>
                分组中的对话会移到“未分组”。
              </CatalystAlertDialog.Description>
              {deletePending ? <p aria-live="polite">正在移动 {deleteThreadCount} 条对话…</p> : null}
              {deleteMessage ? <p className="group-dialog-error" role="alert">{deleteMessage}</p> : null}
              {deleteFailure ? (
                <ErrorNotice compact context="分组删除失败；已移动的对话不会自动移回" failure={deleteFailure} />
              ) : null}
              <div className="group-dialog-actions">
                <button
                  aria-label="确认删除分组"
                  disabled={deletePending}
                  onClick={() => void onDelete?.()}
                  type="button"
                >{deletePending ? "正在处理…" : "删除分组"}</button>
                <button disabled={deletePending} onClick={onCancel} ref={cancelRef} type="button">取消</button>
              </div>
            </CatalystAlertDialog.Popup>
          </CatalystAlertDialog.Viewport>
        </CatalystAlertDialog.Portal>
      </CatalystAlertDialog.Root>
    );
  }

  const colorPicker = (
    <fieldset className="group-color-picker">
      <legend>颜色</legend>
      <CatalystRadioGroup.Root
        className="group-color-options"
        name={`group-color-${groupTitle ?? "new"}`}
        onValueChange={(slot) => setColorSlot(slot)}
        value={colorSlot}
      >
        {Array.from({ length: GROUP_COLOR_SLOT_COUNT }, (_, slot) => (
          <label data-color-slot={slot} key={slot}>
            <CatalystRadioGroup.Radio
              aria-label={`颜色 ${slot + 1}`}
              value={slot}
            >
              <CatalystRadioGroup.Indicator />
            </CatalystRadioGroup.Radio>
            <span aria-hidden="true" />
          </label>
        ))}
      </CatalystRadioGroup.Root>
    </fieldset>
  );

  const submit = () => {
    const value = title.trim();
    if (value) void onCreate?.(value, colorSlot);
  };
  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport>
          <CatalystDialog.Popup
            aria-label="新建分组"
            className="group-dialog"
            initialFocus={titleRef}
          >
            <CatalystField.Root render={<label />}>
              <span>分组名称</span>
              <CatalystInput
                onKeyDown={(event) => {
                  if (event.key === "Enter") submit();
                }}
                onValueChange={setTitle}
                ref={titleRef}
                value={title}
              />
            </CatalystField.Root>
            {colorPicker}
            <div className="group-dialog-actions">
              <button disabled={!title.trim()} onClick={submit} type="button">创建分组</button>
              <button onClick={onCancel} type="button">取消</button>
            </div>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}
