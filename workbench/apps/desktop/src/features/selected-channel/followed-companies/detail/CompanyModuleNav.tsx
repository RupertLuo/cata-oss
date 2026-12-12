import { COMPANY_MODULES } from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { CatalystTabs } from "../../../../ui/components/tabs/CatalystTabs";
import { COMPANY_MODULE_LABELS } from "./module-config";

export function CompanyModuleNav() {
  return (
    <CatalystTabs.List aria-label="企业资料分类" className="followed-company-module-nav">
        {COMPANY_MODULES.map((module) => (
          <CatalystTabs.Tab
            aria-controls={`followed-company-panel-${module}`}
            id={`followed-company-tab-${module}`}
            key={module}
            value={module}
          >{COMPANY_MODULE_LABELS[module]}</CatalystTabs.Tab>
        ))}
    </CatalystTabs.List>
  );
}
