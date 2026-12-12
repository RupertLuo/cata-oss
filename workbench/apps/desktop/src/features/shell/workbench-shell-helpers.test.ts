import { describe, expect, it } from "vitest";

import {
  commandErrorMessage,
  localizedCommandFailure,
  quarantinedDataNotice,
  unavailableDataLocations,
} from "./workbench-shell-helpers";

describe("commandErrorMessage", () => {
  it("tells a PPT Pro user what to actually do about each gate", () => {
    // These are distinct failures with distinct remedies. Collapsing them into one message is what
    // made "PPT Pro 发送不出去" impossible to act on: the Skill gate wants a fresh login, the model
    // gate wants patience, and a missing template wants a different template.
    expect(commandErrorMessage("ppt_pro_skill_unavailable")).toContain("重新登录");
    expect(commandErrorMessage("ppt_pro_unavailable")).toContain("重启");
    expect(commandErrorMessage("model_unavailable")).toContain("模型");
    expect(commandErrorMessage("template_not_found")).toContain("模板");
  });

  it("leaves unknown messages to the retained structured failure", () => {
    expect(commandErrorMessage("something_new")).toBeNull();
  });

  it("still translates the codes it knows", () => {
    expect(commandErrorMessage("account_required")).toBe("请重新登录 Cata。");
    expect(commandErrorMessage("interaction_not_pending")).toBe("该交互已结束，请刷新当前对话。");
    expect(commandErrorMessage("points_exhausted")).toBe(
      "当前账户的使用额度已用完。",
    );
    expect(commandErrorMessage("quota_unavailable")).toBe(
      "暂时无法确认账户的剩余使用额度。",
    );
  });

  it("does not show a duplicate English action under localized quota errors", () => {
    expect(localizedCommandFailure({
      status: 402,
      code: "points_exhausted",
      message: "Cata points are exhausted.",
      action: "Contact an administrator to adjust the balance or change the Plan.",
      retryable: false,
      diagnostic: null,
    })).toMatchObject({
      message: "当前账户的使用额度已用完。",
      action: "请联系管理员调整额度或切换计划。",
    });
  });
});

describe("quarantinedDataNotice", () => {
  it("identifies a recovery without exposing its internal path in banner labels", () => {
    const notice = quarantinedDataNotice({
      backupLocation: null,
      quarantine: [],
      databases: [{
        domain: "meeting",
        version: 1,
        status: "rebuilt",
        reason: "数据无法读取，原数据已完整保留在 /private/customer/.quarantined-data/meeting-1",
      }],
    });

    expect(notice?.labels).toEqual(["会议"]);
    expect(notice?.id).toBe("v1-meeting:meeting-1");
    expect(JSON.stringify(notice)).not.toContain("/private/customer");
  });

  it("keeps an unavailable source path out of the global banner model", () => {
    expect(unavailableDataLocations({
      backupLocation: null,
      quarantine: [],
      databases: [{
        domain: "todos",
        version: 0,
        status: "unavailable",
        reason: "数据无法读取，原数据仍保留在 /customer/todos-v1.json",
      }],
    })).toEqual([{ domain: "todos", label: "待办" }]);
  });
});
