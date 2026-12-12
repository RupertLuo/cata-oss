import {
  useCallback,
} from "react";

import type { DesktopUpdateState } from "../../../state/desktop-update";
import { recordFailure } from "../../../platform/error-diagnostics";

export interface DesktopUpdateCoordinatorOptions {
  update: DesktopUpdateState | null;
  requestInstall(): Promise<unknown> | unknown;
}

export interface DesktopUpdateCoordinator {
  deferred: boolean;
  frozen: boolean;
  install(): Promise<void>;
}

export function useDesktopUpdateCoordinator({
  update,
  requestInstall,
}: DesktopUpdateCoordinatorOptions): DesktopUpdateCoordinator {
  const frozen = update?.state === "installing"
    || update?.state === "recovering"
    || update?.state === "handoffUnknown";
  const install = useCallback(async () => {
    if (frozen) return;
    try {
      await requestInstall();
    } catch (error) {
      recordFailure("desktop-update.install.request", error);
    }
  }, [frozen, requestInstall]);

  return {
    deferred: false,
    frozen,
    install,
  };
}
