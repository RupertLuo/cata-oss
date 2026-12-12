import { useState } from "react";

import type {
  AccountSnapshot,
  AccountUsageResource,
} from "../../local-backend/contracts";
import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";

export interface AccountQuotaPopoverProps {
  account: AccountSnapshot;
  accountUsage: AccountUsageResource | null;
  onRefreshAccountUsage(): unknown;
}

const pointsFormatter = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
});

export function AccountQuotaPopover({
  account,
  accountUsage,
  onRefreshAccountUsage,
}: AccountQuotaPopoverProps) {
  const [open, setOpen] = useState(false);
  if (!account.authenticated || account.access !== "active") {
    return <AccountIdentity account={account} />;
  }
  const points = accountUsage?.points;
  const available = points?.status === "available";
  const name = account.user?.name ?? "Cata 用户";
  return (
    <CatalystPopover.Root
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) onRefreshAccountUsage();
      }}
      open={open}
    >
      <CatalystPopover.Trigger
        aria-expanded={open}
        aria-label="账户用量"
        className="rail-account-trigger"
        type="button"
      >
        <AccountIdentity account={account} />
      </CatalystPopover.Trigger>
      <CatalystPopover.Portal>
        <CatalystPopover.Positioner align="start" side="top" sideOffset={8}>
          <CatalystPopover.Popup
            aria-label="账户用量"
            className="account-quota-popover"
          >
            <div className="account-quota-identity">
              <span aria-hidden="true" className="rail-account-avatar">
                {initial(name)}
              </span>
              <span>
                <CatalystPopover.Title render={<strong />}>
                  {name}
                </CatalystPopover.Title>
                <small>{account.user?.email ?? "已连接"}</small>
              </span>
            </div>
            <div className="account-quota-content">
              <span className="account-quota-label">剩余用量</span>
              <div className="account-quota-metrics">
                <strong>
                  {available
                    ? `${pointsFormatter.format(points.remainingPoints)} 积分`
                    : "—"}
                </strong>
                <span>
                  {available
                    ? remainingPercent(points.remainingPoints, points.grantedPoints)
                    : "—"}
                </span>
                <span>{available ? resetDate(points.resetsAt) : "—"}</span>
              </div>
            </div>
          </CatalystPopover.Popup>
        </CatalystPopover.Positioner>
      </CatalystPopover.Portal>
    </CatalystPopover.Root>
  );
}

function AccountIdentity({ account }: { account: AccountSnapshot }) {
  const name = account.user?.name ?? "Cata 用户";
  return (
    <>
      <span aria-hidden="true" className="rail-account-avatar">
        {initial(name)}
      </span>
      <span className="rail-account-identity">
        <strong>{name}</strong>
        <small>
          {account.user?.email ?? (account.authenticated ? "已连接" : "未登录")}
        </small>
      </span>
    </>
  );
}

function initial(name: string): string {
  return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "C";
}

function remainingPercent(remaining: number, granted: number): string {
  if (granted === 0) return "0%";
  const ratio = Math.min(1, Math.max(0, remaining / granted));
  return `${Math.floor(ratio * 100)}%`;
}

function resetDate(value: number | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}
