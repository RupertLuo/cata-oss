import type { RefObject } from "react";

import { CatalystAlertDialog } from "../../../ui/components/dialog/CatalystAlertDialog";
import { CatalystCheckbox } from "../../../ui/components/form/CatalystCheckbox";

import type { WechatConfigurationController } from "./useWechatConfigurationController";

export function WechatConfirmationDialogs({
  controller,
  portalContainer,
}: {
  controller: WechatConfigurationController;
  portalContainer: RefObject<HTMLDivElement | null>;
}) {
  return (
    <>
      {controller.bulkCancelOpen ? (
        <CatalystAlertDialog.Root
          onOpenChange={(open) => {
            if (!open && !controller.locked) controller.cancelBulkCancel();
          }}
          open
        >
          <CatalystAlertDialog.Portal container={portalContainer}>
            <CatalystAlertDialog.Viewport className="wechat-confirm-scrim">
              <CatalystAlertDialog.Popup className="wechat-confirm-dialog">
                <CatalystAlertDialog.Title render={<h3 />}>
                  取消全部订阅
                </CatalystAlertDialog.Title>
                <CatalystAlertDialog.Description>
                  取消后所有公众号都不再更新。历史内容默认保留，之后重新订阅仍可继续查看。
                </CatalystAlertDialog.Description>
                <label>
                  <CatalystCheckbox.Root
                    checked={controller.bulkClearHistory}
                    onCheckedChange={(checked) => controller.setBulkClearHistory(checked)}
                  >
                    <CatalystCheckbox.Indicator />
                  </CatalystCheckbox.Root>
                  同时清空全部公众号历史内容
                </label>
                {controller.bulkClearHistory ? (
                  <p className="wechat-destructive-note">全部历史内容和已下载文件都会删除，无法恢复。</p>
                ) : null}
                <div>
                  <button className="secondary-button" onClick={controller.cancelBulkCancel} type="button">返回</button>
                  <button
                    className={controller.bulkClearHistory ? "danger-button" : "primary-button"}
                    disabled={controller.locked || controller.membershipBlocked}
                    onClick={() => void controller.runMutation(() => controller.actions.onSetAllSubscriptions({
                      subscribed: false,
                      clearHistory: controller.bulkClearHistory,
                    })).then((succeeded) => {
                      if (succeeded) controller.finishBulkCancel();
                    })}
                    type="button"
                  >确认取消全部订阅</button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}

      {controller.cancelAccount ? (
        <CatalystAlertDialog.Root
          onOpenChange={(open) => {
            if (!open && !controller.membershipPending(controller.cancelAccount!.accountId)) {
              controller.cancelUnsubscribe();
            }
          }}
          open
        >
          <CatalystAlertDialog.Portal container={portalContainer}>
            <CatalystAlertDialog.Viewport className="wechat-confirm-scrim">
              <CatalystAlertDialog.Popup className="wechat-confirm-dialog">
                <CatalystAlertDialog.Title className="catalyst-visually-hidden">
                  取消订阅{controller.cancelAccount.nickname}
                </CatalystAlertDialog.Title>
                <h3>取消订阅“{controller.cancelAccount.nickname}”</h3>
                <CatalystAlertDialog.Description>
                  取消后不再更新该公众号。历史文章默认保留，之后恢复订阅仍可继续查看。
                </CatalystAlertDialog.Description>
                <label>
                  <CatalystCheckbox.Root
                    checked={controller.clearHistory}
                    onCheckedChange={(checked) => controller.setClearHistory(checked)}
                  >
                    <CatalystCheckbox.Indicator />
                  </CatalystCheckbox.Root>
                  同时清空本地历史文章
                </label>
                {controller.clearHistory ? (
                  <p className="wechat-destructive-note">此操作会删除已下载内容，无法撤销。</p>
                ) : null}
                <div>
                  <button
                    className="secondary-button"
                    disabled={controller.membershipPending(controller.cancelAccount.accountId)}
                    onClick={controller.cancelUnsubscribe}
                    type="button"
                  >返回</button>
                  <button
                    className={controller.clearHistory ? "danger-button" : "primary-button"}
                    disabled={controller.membershipPending(controller.cancelAccount.accountId)}
                    onClick={() => void controller.runMembershipMutation(
                      controller.cancelAccount!.accountId,
                      () => controller.actions.onSetSubscription(
                        controller.cancelAccount!.accountId,
                        { subscribed: false, clearHistory: controller.clearHistory },
                      ),
                    ).then((succeeded) => {
                      if (succeeded) controller.finishUnsubscribe();
                    })}
                    type="button"
                  >{controller.membershipPending(controller.cancelAccount.accountId)
                    ? "取消中…"
                    : "确认取消订阅"}</button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}

      {controller.deleteCategory ? (
        <CatalystAlertDialog.Root
          onOpenChange={(open) => {
            if (!open && !controller.locked) controller.cancelDeleteCategory();
          }}
          open
        >
          <CatalystAlertDialog.Portal container={portalContainer}>
            <CatalystAlertDialog.Viewport className="wechat-confirm-scrim">
              <CatalystAlertDialog.Popup className="wechat-confirm-dialog">
                <CatalystAlertDialog.Title className="catalyst-visually-hidden">
                  删除分类{controller.deleteCategory.displayName}
                </CatalystAlertDialog.Title>
                <h3>删除分类“{controller.deleteCategory.displayName}”</h3>
                <CatalystAlertDialog.Description>
                  分类中的公众号会移到“未分类”，订阅状态和历史文章都不会改变。
                </CatalystAlertDialog.Description>
                <div>
                  <button className="secondary-button" onClick={controller.cancelDeleteCategory} type="button">返回</button>
                  <button
                    className="danger-button"
                    disabled={controller.locked}
                    onClick={() => void controller.runMutation(() => controller.actions.onDeleteCategory(
                      controller.deleteCategory!.categoryId,
                    )).then((succeeded) => {
                      if (succeeded) controller.finishDeleteCategory();
                    })}
                    type="button"
                  >删除分类</button>
                </div>
              </CatalystAlertDialog.Popup>
            </CatalystAlertDialog.Viewport>
          </CatalystAlertDialog.Portal>
        </CatalystAlertDialog.Root>
      ) : null}
    </>
  );
}
