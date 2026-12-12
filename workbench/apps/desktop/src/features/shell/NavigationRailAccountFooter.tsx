// Boundary: navigation footer for the open-source local edition; delegates every action.

import {
  Archive,
  BookOpen,
  KeyRound,
  Settings,
} from "lucide-react";

import type {
  AccountSnapshot,
  AccountUsageResource,
} from "../../local-backend/contracts";
import type { DesktopUpdateState } from "../../state/desktop-update";
import { TooltipButton } from "../../ui/patterns/tooltip-button/TooltipButton";
import { useUserGuide } from "../user-guide/UserGuideContext";

export interface NavigationRailAccountFooterProps {
  account: AccountSnapshot;
  accountUsage?: AccountUsageResource | null;
  apiKeyMissing?: boolean;
  archivedActive?: boolean;
  desktopUpdate?: DesktopUpdateState | null;
  desktopUpdateInstallDeferred?: boolean;
  onCheckDesktopUpdate?: () => unknown;
  onLogout(): void;
  onOpenArchived?: () => void;
  onOpenProviderCredentials?: () => void;
  onOpenSettings?: () => void;
  onPrepareDesktopUpdateInstall?: () => unknown;
  onRefreshAccountUsage?: () => unknown;
  onRetryDesktopUpdateRecovery?: () => unknown;
}

export function NavigationRailAccountFooter({
  apiKeyMissing = false,
  archivedActive = false,
  onOpenArchived,
  onOpenProviderCredentials,
  onOpenSettings,
}: NavigationRailAccountFooterProps) {
  const openGuide = useUserGuide();
  return (
    <>
      {openGuide && <button data-user-guide-trigger className="rail-feature-button" type="button" onClick={() => openGuide()}><BookOpen aria-hidden="true" size={16} />使用指引</button>}
      <div className="rail-account">
        <TooltipButton
          aria-label="DeepSeek API Key"
          className={`rail-icon-button${apiKeyMissing ? " is-active" : ""}`}
          disabled={!onOpenProviderCredentials}
          label={apiKeyMissing ? "请配置 DeepSeek API Key" : "DeepSeek API Key"}
          onClick={onOpenProviderCredentials}
          type="button"
        >
          <KeyRound aria-hidden="true" size={16} />
        </TooltipButton>
        <TooltipButton
          aria-label="已归档"
          aria-pressed={archivedActive}
          className="rail-icon-button"
          disabled={!onOpenArchived}
          label="已归档"
          onClick={onOpenArchived}
          type="button"
        >
          <Archive aria-hidden="true" size={16} />
        </TooltipButton>
        <TooltipButton
          aria-label="设置"
          className="rail-icon-button"
          disabled={!onOpenSettings}
          label="设置"
          onClick={onOpenSettings}
          type="button"
        >
          <Settings aria-hidden="true" size={16} />
        </TooltipButton>
      </div>
    </>
  );
}
