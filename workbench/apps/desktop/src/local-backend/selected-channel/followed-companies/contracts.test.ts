import { describe, expect, it } from "vitest";

import {
  COMPANY_MODULES,
  decodeCompanyDetailResource,
  decodeCompanyEventPageResource,
  decodeCompanyPageResource,
  decodeCompanyResource,
  decodeCompanySearchResource,
  decodeCompanyUpdateStatusResource,
  decodeFollowedCompaniesOverviewResource,
  decodeModuleRowPageResource,
  decodeQccLoginStatusResource,
} from "./contracts";

const company = {
  unifiedSocialCreditCode: "91310000677833266F",
  name: "示例企业",
  status: "存续",
  followed: true,
  followedAtMs: 1,
  unfollowedAtMs: null,
  updatedAtMs: 2,
};

const moduleDetail = (module: typeof COMPANY_MODULES[number]) => ({
  module,
  resultKind: "ready" as const,
  lastSuccessAtMs: 3,
  latestRunState: "succeeded" as const,
  latestRunResultKind: "ready" as const,
  latestRunFinishedAtMs: 3,
  latestRunErrorCode: null,
  directRows: [{ rowId: `${module}-row`, fields: [{ key: "name", label: "名称", value: "示例" }] }],
});

const detail = {
  company,
  latestUpdateState: "partial",
  latestUpdateErrorCode: null,
  modules: COMPANY_MODULES.map(moduleDetail),
};

const event = {
  eventId: "event-1",
  runId: "run-1",
  unifiedSocialCreditCode: company.unifiedSocialCreditCode,
  module: "shareholders",
  severity: "attention",
  changeKind: "changed",
  rowId: "row-1",
  fieldKey: "ratio",
  fieldLabel: "持股比例",
  before: "10%",
  after: "20%",
  discoveredAtMs: 4,
};

const runningUpdate = {
  status: "running",
  runId: "run-1",
  totalCompanies: 2,
  completedCompanies: 1,
  currentCompanyName: "示例企业",
  currentModule: "registration",
  stopRequested: false,
  errorCode: null,
  startedAtMs: 1,
  finishedAtMs: null,
};

describe("followed companies contracts", () => {
  it("strictly decodes every renderer resource without exposing QCC internals", () => {
    expect(decodeFollowedCompaniesOverviewResource({
      followedCompanyCount: 1,
      latestRunEventCount: 2,
      attentionEventCount: 1,
      needsAttentionCompanyCount: 1,
      lastUpdateAtMs: 3,
    })).toMatchObject({ followedCompanyCount: 1 });
    expect(decodeCompanyPageResource({ data: [company], nextOffset: null, total: 1 }))
      .toMatchObject({ data: [company], total: 1 });
    expect(decodeCompanyDetailResource(detail))
      .toMatchObject({ company, latestUpdateState: "partial", modules: detail.modules });
    expect(decodeModuleRowPageResource({
      data: [{ rowId: "row-1", fields: [{ key: "name", label: "名称", value: "示例" }] }],
      nextOffset: null,
      total: 1,
    })).toMatchObject({ total: 1 });
    expect(decodeCompanyEventPageResource({
      data: [event],
      nextOffset: null,
      total: 1,
    })).toMatchObject({ total: 1 });
    expect(decodeQccLoginStatusResource({ status: "loggedIn" })).toEqual({ status: "loggedIn" });
    expect(decodeCompanySearchResource({
      searchSessionId: "search-1",
      groups: [{
        queryId: "query-1",
        originalQuery: "示例",
        candidates: [{
          candidateId: "candidate-1",
          name: "示例企业",
          unifiedSocialCreditCode: company.unifiedSocialCreditCode,
          status: "存续",
          legalRepresentative: "张三",
          region: "上海",
          registeredCapital: "100万元",
          establishedOn: "2020-01-01",
        }],
      }],
    })).toMatchObject({ searchSessionId: "search-1" });
    expect(decodeCompanySearchResource({
      searchSessionId: "search-2",
      groups: [{
        queryId: "query-2",
        originalQuery: "模糊名称",
        candidates: [{
          candidateId: "candidate-2",
          name: "模糊名称有限公司",
          unifiedSocialCreditCode: null,
          status: "存续",
          legalRepresentative: "李四",
          region: "上海",
          registeredCapital: "100万元",
          establishedOn: "2020-01-01",
        }],
      }],
    }).groups[0]?.candidates[0]?.unifiedSocialCreditCode).toBeNull();
    expect(decodeCompanyUpdateStatusResource(runningUpdate))
      .toMatchObject({ status: "running", completedCompanies: 1 });
    expect(decodeCompanyUpdateStatusResource({
      ...runningUpdate,
      status: "waitingForUser",
      currentModule: "shareholders",
      errorCode: "human_verification_required",
    })).toMatchObject({ status: "waitingForUser", runId: "run-1" });
  });

  it.each([
    [{ ...company, keyNo: "secret" }],
    [{ ...company, qccUrl: "https://www.qcc.com/firm/secret" }],
    [{ ...company, raw: "html" }],
    [{ ...company, status: null, extra: true }],
  ])("rejects expanded company fields", (value) => {
    expect(() => decodeCompanyResource(value)).toThrow();
  });

  it.each([
    [{ data: [company], nextOffset: -1, total: 1 }],
    [{ data: [company], nextOffset: 1.5, total: 1 }],
    [{ data: [company], nextOffset: Number.MAX_SAFE_INTEGER + 1, total: 1 }],
    [{ data: [company], nextOffset: null, total: -1 }],
    [{ data: [company], nextOffset: null, total: 0 }],
  ])("rejects invalid company pagination", (value) => {
    expect(() => decodeCompanyPageResource(value)).toThrow();
  });

  it.each([
    ["unknown", { status: "signedIn" }],
    ["null", { status: null }],
    ["expanded", { status: "loggedIn", cookie: "secret" }],
  ])("rejects invalid login status: %s", (_label, value) => {
    expect(() => decodeQccLoginStatusResource(value)).toThrow();
  });

  it("rejects invalid status counts and unknown module enums", () => {
    expect(() => decodeCompanyUpdateStatusResource({
      status: "running",
      runId: "run-1",
      totalCompanies: 1,
      completedCompanies: 2,
      currentCompanyName: null,
      currentModule: "financialData",
      stopRequested: false,
      errorCode: null,
      startedAtMs: 1,
      finishedAtMs: null,
    })).toThrow();
  });

  it.each([
    ["missing", { ...detail, modules: detail.modules.slice(0, -1) }],
    ["duplicate", { ...detail, modules: [detail.modules[0], ...detail.modules.slice(0, -1)] }],
    ["out of order", {
      ...detail,
      modules: [detail.modules[1], detail.modules[0], ...detail.modules.slice(2)],
    }],
    ["null modules", { ...detail, modules: null }],
    ["expanded detail", { ...detail, keyNo: "secret" }],
  ])("rejects a detail whose module set is %s", (_label, value) => {
    expect(() => decodeCompanyDetailResource(value)).toThrow();
  });

  it.each([
    ["idle with run", {
      status: "idle", runId: "run-1", totalCompanies: 0, completedCompanies: 0,
      currentCompanyName: null, currentModule: null, stopRequested: false,
      errorCode: null, startedAtMs: null, finishedAtMs: null,
    }],
    ["idle with current", {
      status: "idle", runId: null, totalCompanies: 0, completedCompanies: 0,
      currentCompanyName: "企业", currentModule: null, stopRequested: false,
      errorCode: null, startedAtMs: null, finishedAtMs: null,
    }],
    ["running without run", { ...runningUpdate, runId: null }],
    ["running without start", { ...runningUpdate, startedAtMs: null }],
    ["running with finish", { ...runningUpdate, finishedAtMs: 2 }],
    ["terminal without finish", {
      ...runningUpdate, status: "failed", currentCompanyName: null,
      currentModule: null, errorCode: "task_failed",
    }],
    ["terminal with current", {
      ...runningUpdate, status: "partial", currentCompanyName: "企业",
      currentModule: null, finishedAtMs: 2,
    }],
    ["terminal before start", {
      ...runningUpdate, status: "succeeded", completedCompanies: 2,
      currentCompanyName: null, currentModule: null, startedAtMs: 3, finishedAtMs: 2,
    }],
    ["succeeded before all companies complete", {
      ...runningUpdate, status: "succeeded", currentCompanyName: null,
      currentModule: null, finishedAtMs: 2,
    }],
  ])("rejects unreachable update status: %s", (_label, value) => {
    expect(() => decodeCompanyUpdateStatusResource(value)).toThrow();
  });

  it("accepts terminal update status and finite JSON fractions", () => {
    expect(decodeCompanyUpdateStatusResource({
      ...runningUpdate,
      status: "succeeded",
      completedCompanies: 2,
      currentCompanyName: null,
      currentModule: null,
      finishedAtMs: 2,
    }).status).toBe("succeeded");
    expect(decodeCompanyEventPageResource({
      data: [{ ...event, before: { ratio: [1.25] } }], nextOffset: null, total: 1,
    }).data[0]?.before).toEqual({ ratio: [1.25] });
  });

  it.each([
    ["unsafe nested integer", {
      data: [{ ...event, before: { nested: [Number.MAX_SAFE_INTEGER + 1] } }],
      nextOffset: null,
      total: 1,
    }],
    ["null required field", {
      data: [{ ...event, fieldKey: null }], nextOffset: null, total: 1,
    }],
    ["expanded event", {
      data: [{ ...event, raw: "secret" }], nextOffset: null, total: 1,
    }],
  ])("rejects invalid event JSON contract: %s", (_label, value) => {
    expect(() => decodeCompanyEventPageResource(value)).toThrow();
  });
});
