import type { CompanyModule } from "../../../../local-backend/selected-channel/followed-companies/contracts";

export const COMPANY_MODULE_LABELS: Record<CompanyModule, string> = {
  overview: "企业概览",
  registration: "工商信息",
  riskOverview: "风险概览",
  actualController: "实际控制人",
  peerAnalysis: "同业分析",
  shareholders: "股东信息",
  keyPersonnel: "主要人员",
  outwardInvestments: "对外投资",
  controlledCompanies: "控制企业",
  changeRecords: "变更记录",
  branches: "分支机构",
};

export const DIRECT_MODULES = new Set<CompanyModule>([
  "overview", "registration", "riskOverview", "actualController", "peerAnalysis",
]);

export const TABLE_MODULES = new Set<CompanyModule>([
  "shareholders", "keyPersonnel", "outwardInvestments", "controlledCompanies",
  "changeRecords", "branches",
]);
