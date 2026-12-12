// Boundary: shared company-module retained-data presentation; never infers a new collection state.

import type { CompanyModuleDetailResource } from "../../../../local-backend/selected-channel/followed-companies/contracts";

export function hasRetainedModuleData(
  detail: CompanyModuleDetailResource,
): boolean {
  return (
    detail.lastSuccessAtMs !== null &&
    (detail.latestRunState === "failed" ||
      detail.latestRunResultKind === "failed" ||
      detail.latestRunResultKind === "unavailable")
  );
}

export function RetainedModuleNotice() {
  return (
    <p className="followed-company-module-retained" role="status">
      本轮更新未完成，当前展示上次成功数据。
    </p>
  );
}
