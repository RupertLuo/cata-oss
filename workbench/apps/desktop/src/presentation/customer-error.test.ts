import { describe, expect, it } from "vitest";

import type { AppFailure } from "../local-backend/app-failure";
import { customerFacingFailure } from "./customer-error";

function failure(code: string, overrides: Partial<AppFailure> = {}): AppFailure {
  return {
    status: 503,
    code,
    message: "Raw backend message from /Users/customer/private.db",
    action: "Inspect https://internal.example.test and retry.",
    retryable: true,
    diagnostic: {
      source: "local-api",
      rawCode: "RAW_BACKEND_CODE",
      rawMessage: "Raw backend diagnostic.",
      rawAction: null,
    },
    ...overrides,
  };
}

describe("customerFacingFailure", () => {
  it.each(["project_not_found", "task_not_found"])("explains %s as account membership availability", (code) => {
    const shown = customerFacingFailure(failure(code));
    expect(shown.message).toContain("当前账号无法访问");
    expect(shown.message).toContain("归属尚未恢复");
    expect(shown.action).toContain("确认登录账号");
    expect(shown.action).not.toContain("文件是否仍存在");
  });
  it("keeps unknown side effects distinct from failure and advises verification", () => {
    expect(customerFacingFailure(failure("operation_outcome_unknown", { retryable: false })))
      .toMatchObject({
        code: "operation_outcome_unknown",
        retryable: false,
        message: "操作可能已经完成，但暂时无法确认结果。",
        action: "请先核验原对话或目标文件，不要新建请求重复操作；如无法确认，请复制问题详情联系支持。",
      });
  });
  // The Runtime may already have applied a mutation before its answer failed to parse, so this
  // copy must send the customer to verify rather than resubmit.
  it("sends an unreadable Runtime response to verification before any retry", () => {
    expect(customerFacingFailure(failure("runtime_response_invalid"))).toMatchObject({
      code: "runtime_response_invalid",
      message: "本次操作的返回结果无法识别。",
      action: "请先确认操作是否已生效，未生效再重试；如持续发生，请重启 Cata 或复制问题详情联系支持。",
    });
  });

  it.each([
    ["response_contract_invalid", "返回的数据格式异常，暂时无法显示更新。"],
    ["meeting_transcription_unavailable", "会议转写服务暂时不可用。"],
    ["broker_reports_unavailable", "券商研报库暂时不可用。"],
    ["selected_channel_home_unavailable", "精选频道首页暂时不可用。"],
    ["ppt_pro_unavailable", "PPT Pro 暂时不可用，请重启 Cata 后重试。"],
    ["settings_update_failed", "设置操作未完成。"],
  ])("maps %s to customer copy", (code, message) => {
    expect(customerFacingFailure(failure(code))).toMatchObject({ code, message });
  });

  it("does not expose unknown product fields and retains approved diagnostics", () => {
    const original = failure("future_backend_failure");

    expect(customerFacingFailure(original)).toMatchObject({
      ...original,
      message: "本次操作未完成。",
      action: "请重试；如持续发生，请复制问题详情联系支持。",
    });
  });

  it("does not recommend retrying a terminal unknown failure", () => {
    expect(customerFacingFailure(failure("terminal_failure", { retryable: false })).action)
      .toBe("请检查当前状态；如持续发生，请复制问题详情联系支持。");
  });

  it("does not replace a specific module recovery path with a broad domain fallback", () => {
    expect(customerFacingFailure(failure("meeting_transcription_unavailable")))
      .toMatchObject({
        message: "会议转写服务暂时不可用。",
        action: "请稍后重试；如持续发生，请重启 Cata。",
      });
    expect(customerFacingFailure(failure("meeting_sources_changed", { retryable: false })))
      .toMatchObject({
        message: "会议资料已在其他位置更新。",
        action: "请刷新会议资料，确认最新顺序后再保存。",
      });
    expect(customerFacingFailure(failure("qcc_login_check_failed"))).toMatchObject({
      message: "企业信息服务的登录状态暂时无法检查。",
      action: "请确认已完成登录后重试。",
    });
  });

  it("does not recommend retrying a terminal domain failure", () => {
    expect(customerFacingFailure(failure("meeting_future_failure", { retryable: false })).action)
      .toBe("请检查当前状态；如持续发生，请复制问题详情联系支持。");
  });

  it.each([
    ["artifact_open_failed", "无法用默认应用打开文件。"],
    ["artifact_save_failed", "文件未能保存。"],
    ["attachment_reveal_failed", "无法打开文件所在位置。"],
    ["file_open_with_failed", "无法打开“打开方式”窗口。"],
    ["file_copy_path_failed", "文件路径未能复制。"],
    ["file_copy_content_failed", "文件内容未能复制。"],
    ["thread_history_load_failed", "对话记录未能加载。"],
    ["thread_hydration_failed", "对话内容未能加载。"],
  ])("preserves the operation-specific recovery guidance for %s", (code, message) => {
    const presented = customerFacingFailure(failure(code));
    expect(presented.message).toBe(message);
    expect(presented.action).toBeTruthy();
    expect(presented.action).not.toContain("当前是否有访问权限");
  });

  it.each(["transfer_station_add_failed", "transfer_station_clear_failed"])(
    "uses the transfer station name consistently for %s",
    (code) => {
      const presented = customerFacingFailure(failure(code));
      expect(presented.message).toContain("中转站");
      expect(presented.message).not.toContain("资料库");
    },
  );

  it.each([
    "meeting_transcription_unavailable",
    "broker_history_unavailable",
    "selected_channel_future_failure",
    "turn_failed",
  ])("does not infer preparation or retained data availability from %s alone", (code) => {
    const presented = customerFacingFailure(failure(code));
    expect(`${presented.message}${presented.action}`).not.toMatch(/后台准备|仍可|仍然保留/u);
  });

  it("keeps subscription-specific guidance scoped to the subscription surface", () => {
    expect(customerFacingFailure(failure("wechat_subscription_rate_limited")))
      .toMatchObject({ message: "公众号订阅请求过于频繁。", action: "请稍后重试。" });
    expect(customerFacingFailure(failure("rate_limited")).message).not.toContain("公众号");
    expect(customerFacingFailure(failure("wechat_subscription_source_identity_conflict", {
      retryable: false,
    })).action).toBe("请复制问题详情联系技术支持。");
  });

  it("asks customers to check recovery results before taking further action", () => {
    expect(customerFacingFailure(failure("data_recovery_failed")).action)
      .toContain("请先刷新数据健康状态，确认结果后再决定下一步");
    expect(customerFacingFailure(failure("data_recovery_invalid")).action)
      .toBe("请复制问题详情联系技术支持，不要自行删除数据。");
  });
});
