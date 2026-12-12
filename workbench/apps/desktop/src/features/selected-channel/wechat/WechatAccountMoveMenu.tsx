import { FolderInput } from "lucide-react";
import { useState } from "react";

import type { WechatCategoryResource } from "../../../local-backend/selected-channel/wechat";
import { CatalystMenu } from "../../../ui/components/menu/CatalystMenu";

export function WechatAccountMoveMenu({ accountNickname, disabled, move, targets }: {
  accountNickname: string;
  disabled: boolean;
  move: (categoryId: string) => Promise<boolean>;
  targets: WechatCategoryResource[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <CatalystMenu.Root onOpenChange={setOpen} open={open}>
      <div className="wechat-account-move">
      <CatalystMenu.Trigger
        aria-expanded={open}
        aria-label={`移动${accountNickname}到分类`}
        className="wechat-account-icon-button"
        disabled={disabled || targets.length === 0}
      ><FolderInput aria-hidden="true" size={14} /></CatalystMenu.Trigger>
      <CatalystMenu.Portal>
        <CatalystMenu.Positioner align="end" sideOffset={5}>
          <CatalystMenu.Popup aria-label={`移动${accountNickname}到分类`} className="wechat-account-move-menu">
          {targets.map((category) => (
            <CatalystMenu.Item
              closeOnClick={false}
              key={category.categoryId}
              onClick={() => void move(category.categoryId).then((succeeded) => {
                if (succeeded) setOpen(false);
              })}
            >
              {category.displayName}
            </CatalystMenu.Item>
          ))}
          </CatalystMenu.Popup>
        </CatalystMenu.Positioner>
      </CatalystMenu.Portal>
    </div>
    </CatalystMenu.Root>
  );
}
