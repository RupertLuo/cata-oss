import {
  normalizeAppFailure,
  sanitizeDiagnosticText,
  type AppFailure,
} from "../local-backend/app-failure";

export type { AppFailure, SafeDiagnostic } from "../local-backend/app-failure";

export {
  normalizeAppFailure,
  sanitizeDiagnosticText,
  toAppFailure,
} from "../local-backend/app-failure";

type FailureCopy = Pick<AppFailure, "message" | "action">;
const CUSTOMER_FACING_FAILURE = Symbol("customer-facing-failure");
type CustomerFacingFailure = AppFailure & { [CUSTOMER_FACING_FAILURE]: true };

const CUSTOMER_FAILURE_COPY: Record<string, FailureCopy> = {
  response_contract_invalid: {
    message: "返回的数据格式异常，暂时无法显示更新。",
    action: "已有内容仍可查看。请更新到最新版本；如仍有问题，请复制问题详情联系支持。",
  },
  runtime_response_invalid: {
    message: "本次操作的返回结果无法识别。",
    action: "请先确认操作是否已生效，未生效再重试；如持续发生，请重启 Cata 或复制问题详情联系支持。",
  },
  operation_outcome_unknown: {
    message: "操作可能已经完成，但暂时无法确认结果。",
    action: "请先核验原对话或目标文件，不要新建请求重复操作；如无法确认，请复制问题详情联系支持。",
  },
  diagnostics_copy_failed: {
    message: "诊断材料未能复制到剪贴板。",
    action: "请重试，或保存诊断材料后交给排查者。",
  },
  diagnostics_local_export_required: {
    message: "暂时没有可引用的本机排查资料。",
    action: "请先重新保存排查文件夹，再复制排查指引。",
  },
  browser_operation_failed: {
    message: "浏览器操作未完成。",
    action: "请稍后重试。",
  },
  browser_status_failed: {
    message: "暂时无法读取浏览器状态。",
    action: "请稍后重试。",
  },
  browser_tabs_failed: {
    message: "标签页操作未完成。",
    action: "请稍后重试。",
  },
  browser_navigation_failed: {
    message: "无法打开网址。",
    action: "请检查网址后重试。",
  },
  data_recovery_failed: {
    message: "数据恢复操作未完成。",
    action: "请先刷新数据健康状态，确认结果后再决定下一步；如持续异常，请复制问题详情联系技术支持。",
  },
  data_recovery_invalid: {
    message: "暂时无法确认数据恢复条件。",
    action: "请复制问题详情联系技术支持，不要自行删除数据。",
  },
  no_recoverable_artifacts: {
    message: "未找到可安全隔离的原数据，无法自动恢复。",
    action: "请保留当前数据，复制问题详情联系技术支持。",
  },
  product_feature_load_failed: {
    message: "此功能暂时无法加载。",
    action: "请重试；如持续发生，请重启 Cata。",
  },
  runtime_usage_limit_exceeded: {
    message: "当前账户的使用额度已用完。",
    action: "请联系管理员调整额度或切换计划。",
  },
  runtime_unauthorized: {
    message: "模型服务授权已失效。",
    action: "请在设置中检查访问凭据。",
  },
  runtime_payment_required: {
    message: "模型服务账户余额不足（HTTP 402）。",
    action: "请前往 DeepSeek 开放平台充值后，在当前对话中继续执行。",
  },
  runtime_forbidden: {
    message: "当前账户无权使用此模型服务。",
    action: "请检查账户权限或选择其他模型。",
  },
  runtime_rate_limited: {
    message: "模型服务请求过于频繁。",
    action: "请稍后重试。",
  },
  runtime_bad_request: {
    message: "本轮请求未被模型服务接受。",
    action: "请调整发送内容后重试。",
  },
  runtime_stream_disconnected: {
    message: "连接已中断，本轮处理未完成。",
    action: "请重试。",
  },
  tool_execution_failed: {
    message: "工具执行未完成。",
    action: "请先查看本轮后续回复；如任务仍未完成，请在对话中说明需要继续的内容。",
  },
  wechat_subscription_failed: {
    message: "公众号订阅未完成。",
    action: "请稍后查看订阅状态。",
  },
  wechat_subscription_quota_exceeded: {
    message: "已达到个人自订阅公众号数量上限。",
    action: "请取消不再需要的订阅后重试。",
  },
  wechat_subscription_idempotency_conflict: {
    message: "这次订阅请求与已有请求不一致。",
    action: "请刷新订阅状态后重新提交。",
  },
  wechat_subscription_invalid_wechat_article_link: {
    message: "无法识别这篇公众号文章。",
    action: "请从微信复制有效的公众号文章链接后重试。",
  },
  wechat_subscription_queue_paused: {
    message: "公众号订阅服务暂时暂停。",
    action: "请稍后查看订阅状态。",
  },
  wechat_subscription_device_unavailable: {
    message: "公众号订阅服务暂时不可用。",
    action: "请稍后查看订阅状态。",
  },
  wechat_subscription_source_identity_conflict: {
    message: "暂时无法确认公众号身份。",
    action: "请复制问题详情联系技术支持。",
  },
  wechat_subscription_rate_limited: {
    message: "公众号订阅请求过于频繁。",
    action: "请稍后重试。",
  },
  diagnostics_export_unavailable: {
    message: "诊断功能暂时不可用。",
    action: "请稍后重试；如持续发生，请复制问题详情联系技术支持。",
  },
  diagnostics_export_invalid_environment: {
    message: "暂时无法生成诊断材料。",
    action: "请复制问题详情联系技术支持，并提供当前应用版本。",
  },
  diagnostics_export_invalid_target: {
    message: "无法将诊断材料保存到所选位置。",
    action: "请选择有写入权限的其他保存位置后重试。",
  },
  diagnostics_export_conflict: {
    message: "所选位置已有同名诊断材料。",
    action: "请选择其他名称或保存位置后重试，已有文件不会被覆盖。",
  },
  diagnostics_export_failed: {
    message: "诊断材料未能保存。",
    action: "请重试或换一个保存位置；仍失败时，请复制问题详情联系技术支持。",
  },
  account_required: {
    message: "需要登录 Cata 账户。",
    action: "请登录后重试。",
  },
  account_revoked: {
    message: "此账户或设备已被撤销。",
    action: "请联系 Cata 管理员。",
  },
  auth_server_unavailable: {
    message: "Cata 身份验证服务暂时不可用。",
    action: "请在服务恢复后重试。",
  },
  authorization_denied: {
    message: "Cata 账户授权被拒绝。",
    action: "请检查账户访问权限或联系 Cata 支持。",
  },
  invalid_credentials: {
    message: "邮箱或密码不正确。",
    action: "请检查邮箱和密码后重试。",
  },
  invite_expired: {
    message: "邀请码已过期。",
    action: "请申请新的邀请码。",
  },
  invite_invalid: {
    message: "邀请码无效。",
    action: "请检查邀请码后重试。",
  },
  invite_redeemed: {
    message: "邀请码已被使用。",
    action: "请使用已激活的账户登录。",
  },
  invite_required: {
    message: "账户尚未激活，请输入邀请码完成激活。",
    action: "请输入邀请码完成激活。",
  },
  automation_unavailable: {
    message: "自动化功能暂时不可用。",
    action: "请重启 Cata；服务恢复后，刷新自动化并重试。",
  },
  archived_threads_unavailable: {
    message: "已归档任务暂时无法加载。",
    action: "请稍后重试。",
  },
  artifact_open_failed: {
    message: "无法用默认应用打开文件。",
    action: "请确认文件仍然存在，或使用“打开方式”选择其他应用。",
  },
  artifact_save_failed: {
    message: "文件未能保存。",
    action: "请确认保存位置有写入权限和足够空间后重试。",
  },
  attachment_reveal_failed: {
    message: "无法打开文件所在位置。",
    action: "请确认文件仍然存在后重试。",
  },
  file_open_with_failed: {
    message: "无法打开“打开方式”窗口。",
    action: "请确认文件仍然存在后重试。",
  },
  file_copy_path_failed: {
    message: "文件路径未能复制。",
    action: "请重新复制；如仍未成功，可在文件所在位置查看路径。",
  },
  file_copy_content_failed: {
    message: "文件内容未能复制。",
    action: "请确认文件可以读取后重新复制。",
  },
  thread_history_load_failed: {
    message: "对话记录未能加载。",
    action: "请重新打开对话；如仍无法加载，请复制问题详情联系支持。",
  },
  thread_hydration_failed: {
    message: "对话内容未能加载。",
    action: "请重新打开对话；如仍无法加载，请复制问题详情联系支持。",
  },
  attachment_import_invalid: {
    message: "无法读取这个文件的信息。",
    action: "请重新选择文件后重试。",
  },
  attachment_aggregate_size_limit_exceeded: {
    message: "所选附件总大小不能超过 256 MiB。",
    action: "请移除部分附件后重试。",
  },
  broker_history_unavailable: {
    message: "研报历史暂时无法读取。",
    action: "请稍后重新打开阅读历史。",
  },
  broker_report_download_failed: {
    message: "券商研报下载失败。",
    action: "请稍后重试下载。",
  },
  broker_report_pdf_open_failed: {
    message: "PDF 无法打开。",
    action: "请检查网络或稍后重试。",
  },
  broker_report_pdf_render_failed: {
    message: "PDF 页面渲染失败。",
    action: "请重新打开研报。",
  },
  broker_reports_unavailable: {
    message: "券商研报库暂时不可用。",
    action: "请检查券商研报服务配置；配置完成或服务恢复后重试。",
  },
  catalog_unavailable: {
    message: "模型服务目录暂时不可用。",
    action: "请重新连接 Cata 本地服务后刷新。",
  },
  credential_request_failed: {
    message: "访问凭据操作未完成。",
    action: "请检查模型服务配置后重试。",
  },
  credential_validation_failed: {
    message: "访问凭据验证失败。",
    action: "请检查模型服务配置后重试。",
  },
  data_root_clear_failed: {
    message: "无法恢复默认数据目录。",
    action: "请检查默认存储位置的访问权限后重试。",
  },
  data_root_set_failed: {
    message: "无法启用所选数据目录。",
    action: "请重新连接存储设备，或选择其他位置后重试。",
  },
  data_root_unavailable: {
    message: "Cata 数据目录暂时不可用。",
    action: "请重新连接存储设备后重试。",
  },
  followed_companies_candidate_expired: {
    message: "候选企业已过期。",
    action: "请重新搜索并选择企业。",
  },
  followed_companies_confirm_failed: {
    message: "关注企业未保存。",
    action: "请重新搜索后重试。",
  },
  followed_companies_search_failed: {
    message: "企业搜索未完成。",
    action: "请检查企业信息服务的登录状态后重试。",
  },
  followed_companies_unavailable: {
    message: "关注企业功能暂时不可用。",
    action: "请重启 Cata 后重试。",
  },
  followed_companies_update_failed: {
    message: "关注企业更新未完成。",
    action: "请检查企业信息服务的登录或访问状态后重试。",
  },
  image_edit_import_failed: {
    message: "无法准备图片编辑。",
    action: "请重新打开图片后重试。",
  },
  integration_refresh_required: {
    message: "集成信息未能更新。",
    action: "请刷新集成列表后重试。",
  },
  integration_revision_stale: {
    message: "集成信息已在其他位置更新。",
    action: "请刷新集成列表后重试。",
  },
  history_fork_failed: {
    message: "无法创建历史副本。",
    action: "请刷新当前对话后重试。",
  },
  meeting_transcription_unavailable: {
    message: "会议转写服务暂时不可用。",
    action: "请稍后重试；如持续发生，请重启 Cata。",
  },
  meeting_unavailable: {
    message: "会议功能暂时不可用。",
    action: "请重启 Cata 后重试。",
  },
  meeting_recovering: {
    message: "会议录音正在后台恢复。",
    action: "恢复完成后会自动更新，你可以继续使用其他功能。",
  },
  meeting_funasr_spawn_failed: {
    message: "会议转写组件无法启动。",
    action: "请检查会议转写组件后重启 Cata。",
  },
  meeting_file_export_failed: {
    message: "会议文件下载失败。",
    action: "请稍后重试。",
  },
  meeting_generation_failed: {
    message: "会议纪要未能开始生成。",
    action: "请稍后重试。",
  },
  meeting_generation_unavailable: {
    message: "会议纪要暂时无法生成。",
    action: "请检查模型服务后重试。",
  },
  meeting_live_cancel_failed: {
    message: "取消启动失败。",
    action: "请重试取消操作。",
  },
  meeting_live_pause_failed: {
    message: "暂停录音失败。",
    action: "请重试暂停操作。",
  },
  meeting_live_resume_failed: {
    message: "继续录音失败。",
    action: "请重试继续操作。",
  },
  meeting_live_start_failed: {
    message: "无法开始录音。",
    action: "请检查会议转写组件后重试。",
  },
  meeting_live_stop_failed: {
    message: "会议保存失败，请到“会议纪要”查看并处理。",
    action: null,
  },
  meeting_abandon_unconfirmed: {
    message: "放弃结果暂未确认，后台仍在处理中。",
    action: "请等待状态更新后再操作。",
  },
  meeting_ai_edit_failed: {
    message: "修改未完成，原纪要仍然保留。",
    action: "请检查模型服务后重试。",
  },
  meeting_archive_failed: {
    message: "未能归档会议，请重试。",
    action: null,
  },
  meeting_conflict: {
    message: "会议仍有未完成任务，请先放弃任务后再归档。",
    action: null,
  },
  meeting_outputs_invalid: {
    message: "会议文件生成不完整。",
    action: "请检查生成结果后重试。",
  },
  meeting_rename_failed: {
    message: "会议重命名失败。",
    action: "请重试。",
  },
  meeting_import_failed: {
    message: "会议导入失败。",
    action: "请确认文件仍然可用后重试。",
  },
  meeting_source_add_failed: {
    message: "会议资料未能添加。",
    action: "请检查所选文件后重试。",
  },
  meeting_source_invalid: {
    message: "所选会议资料无法读取。",
    action: "请重新选择仍然可用的音视频文件。",
  },
  meeting_source_picker_failed: {
    message: "未能打开文件选择器。",
    action: "请稍后重试。",
  },
  meeting_source_remove_failed: {
    message: "会议资料未能移除。",
    action: "请刷新会议资料后重试。",
  },
  meeting_sources_changed: {
    message: "会议资料已在其他位置更新。",
    action: "请刷新会议资料，确认最新顺序后再保存。",
  },
  meeting_sources_confirm_failed: {
    message: "资料顺序未能保存。",
    action: "请检查资料顺序后重试。",
  },
  meeting_stop_unconfirmed: {
    message: "停止结果暂未确认，后台仍在处理中。",
    action: "请等待状态更新后再操作。",
  },
  meeting_transcript_invalid: {
    message: "正式文件尚未替换，请补齐输出或修正来源后重试。",
    action: null,
  },
  migration_copy_failed: {
    message: "旧版 Catalyst 数据迁移失败。",
    action: "请检查新旧数据目录后重试迁移。",
  },
  migration_delete_failed: {
    message: "旧版 Catalyst 数据清理失败。",
    action: "请检查旧数据目录的访问权限后重试。",
  },
  placement_request_failed: {
    message: "无法更新项目位置。",
    action: "请检查当前项目位置后重试。",
  },
  project_not_found: {
    message: "当前账号无法访问此项目，项目可能已移除或归属尚未恢复。",
    action: "请刷新项目列表并确认登录账号；历史项目仍不可见时，请复制问题详情联系技术支持。",
  },
  task_not_found: {
    message: "当前账号无法访问此分组，分组可能已移除或归属尚未恢复。",
    action: "请刷新项目和分组列表并确认登录账号；如仍不可见，请复制问题详情联系技术支持。",
  },
  placement_revision_conflict: {
    message: "项目位置已在其他窗口更新。",
    action: "请检查刷新后的位置，再决定是否重试。",
  },
  mock_product_account_remote_capability_disabled: {
    message: "当前开发账户不支持云端或付费功能。",
    action: null,
  },
  model_unavailable: {
    message: "当前没有可用模型。",
    action: "请先在设置中配置可用模型。",
  },
  network_unavailable: {
    message: "Cata 本地服务暂时不可用。",
    action: "请等待服务恢复后重试。",
  },
  points_exhausted: {
    message: "当前账户的使用额度已用完。",
    action: "请联系管理员调整额度或切换计划。",
  },
  quota_unavailable: {
    message: "暂时无法确认账户的剩余使用额度。",
    action: "请稍后重试。",
  },
  qcc_login_check_failed: {
    message: "企业信息服务的登录状态暂时无法检查。",
    action: "请确认已完成登录后重试。",
  },
  qcc_verification_check_failed: {
    message: "处理状态暂时无法检查。",
    action: "请重试。",
  },
  registration_conflict: {
    message: "该邮箱已注册，请直接登录。",
    action: "请使用已有账户登录。",
  },
  side_conversation_send_failed: {
    message: "发送失败，请重试。",
    action: null,
  },
  runtime_diagnostics_failed: {
    message: "运行诊断暂时不可用。",
    action: "请重新连接 Cata 本地服务后重试。",
  },
  rss_unavailable: {
    message: "行业信息功能暂时不可用。",
    action: "请重启 Cata 后重试。",
  },
  rss_source_sync_failed: {
    message: "该行业信息来源同步未完成。",
    action: "请检查来源状态，系统会稍后重试。",
  },
  rss_sync_failed: {
    message: "行业信息同步未完成。",
    action: "请检查网络或来源状态后重试。",
  },
  selected_channel_home_unavailable: {
    message: "精选频道首页暂时不可用。",
    action: "请重启 Cata 后重试。",
  },
  selected_channel_home_history_failed: {
    message: "历史对话操作失败。",
    action: "请重试。",
  },
  selected_channel_home_start_failed: {
    message: "精选频道消息发送失败。",
    action: "请重试。",
  },
  selected_channel_unavailable: {
    message: "微信公众号功能暂时不可用。",
    action: "请重启 Cata 后重试。",
  },
  settings_revision_conflict: {
    message: "设置已在其他窗口更新。",
    action: "请检查刷新后的设置，再决定是否重试。",
  },
  transfer_station_add_failed: {
    message: "未能放入中转站。",
    action: "请检查内容状态后重试。",
  },
  turn_failed: {
    message: "本次处理未完成，部分操作可能已经执行。",
    action: "请先核验原对话和已有结果，再决定是否重新运行。",
  },
  wechat_content_cache_corrupt: {
    message: "已保存的文章暂时无法读取。",
    action: "请重新同步文章后重试。",
  },
  wechat_article_download_failed: {
    message: "微信公众号文章下载失败。",
    action: "请检查网络后重试。",
  },
  wechat_configuration_failed: {
    message: "微信公众号配置操作未完成。",
    action: "请检查网络后重试。",
  },
  wechat_content_read_failed: {
    message: "离线快照无法读取。",
    action: "请重试；如持续发生，请重新同步文章。",
  },
  wechat_refresh_failed: {
    message: "公众号自动同步未完成。",
    action: "请检查网络、登录或来源状态；系统也会稍后重试。",
  },
};

const DOMAIN_FAILURE_COPY: ReadonlyArray<[RegExp, FailureCopy]> = [
  [/^meeting_/u, { message: "会议操作未完成。", action: "请重试；如持续发生，请重启 Cata。" }],
  [/^(?:broker_|research_)/u, { message: "研报操作未完成。", action: "请稍后重试。" }],
  [/^(?:selected_channel_|wechat_|rss_|followed_companies_|qcc_)/u, {
    message: "精选频道操作未完成。",
    action: "请稍后重试。",
  }],
  [/^ppt_pro_|^template_/u, { message: "PPT Pro 操作未完成。", action: "请检查输入后重试。" }],
  [/^automation_/u, { message: "自动化操作未完成。", action: "请检查配置后重试。" }],
  [/^library_/u, { message: "资料库操作未完成。", action: "请稍后重试。" }],
  [/^transfer_station_/u, { message: "中转站操作未完成。", action: "请稍后重试。" }],
  [/^(?:settings_|provider_|credential_)/u, { message: "设置操作未完成。", action: "请检查设置后重试。" }],
  [/^(?:workspace_|project_|thread_|file_|artifact_|attachment_|document_|preview_)/u, {
    message: "文件或工作区操作未完成。",
    action: "请检查文件是否仍存在以及当前是否有访问权限，然后重试。",
  }],
];

/** Projects a structured failure into bounded customer copy while retaining support diagnostics. */
export function customerFacingFailure(failure: AppFailure): CustomerFacingFailure {
  const commandMessage = commandErrorMessage(failure.code);
  const domainCopy = DOMAIN_FAILURE_COPY.find(([pattern]) => pattern.test(failure.code))?.[1];
  const copy = CUSTOMER_FAILURE_COPY[failure.code]
    ?? (commandMessage ? {
      message: commandMessage,
      action: failure.code === "points_exhausted" || failure.code === "quota_unavailable"
        ? null
        : "请检查当前状态后重试。",
    } : null)
    ?? (domainCopy ? {
      ...domainCopy,
      action: failure.retryable === false
        ? "请检查当前状态；如持续发生，请复制问题详情联系支持。"
        : domainCopy.action,
    } : null)
    ?? {
      message: "本次操作未完成。",
      action: failure.retryable === false
        ? "请检查当前状态；如持续发生，请复制问题详情联系支持。"
        : "请重试；如持续发生，请复制问题详情联系支持。",
    };
  return { ...failure, ...copy, [CUSTOMER_FACING_FAILURE]: true };
}

export function localizedCommandFailure(failure: AppFailure): CustomerFacingFailure {
  const projected = customerFacingFailure(failure);
  const message = commandErrorMessage(failure.code);
  if (!message || failure.code !== "model_unavailable") return projected;
  return {
    ...projected,
    message,
    action: "请稍后重试。",
    [CUSTOMER_FACING_FAILURE]: true,
  };
}

export function isCustomerFacingFailure(failure: AppFailure): boolean {
  return CUSTOMER_FACING_FAILURE in failure;
}

export function formatFailureForCopy(failure: AppFailure, context?: string): string {
  const safeFailure = normalizeAppFailure(failure);
  const safeContext = sanitizeDiagnosticText(context);
  const historical = historicalFailure(failure);
  const lines = [
    ...(safeContext ? [`问题：${safeContext}`] : []),
    ...(historical ? ["记录类型：历史错误"] : []),
    ...(historical?.occurredAtMs == null
      ? []
      : [`发生时间：${new Date(historical.occurredAtMs).toISOString()}`]),
    `说明：${safeFailure.message}`,
    ...(safeFailure.action === null ? [] : [`处理建议：${safeFailure.action}`]),
    `${historical ? "历史错误代码" : "错误代码"}：${historical?.code ?? safeFailure.code}`,
    ...(safeFailure.status === null ? [] : [`HTTP 状态：${safeFailure.status}`]),
    ...(safeFailure.retryable === null ? [] : [`可重试：${safeFailure.retryable ? "是" : "否"}`]),
  ];
  if (safeFailure.diagnostic) {
    lines.push(
      "技术信息（供支持人员定位）",
      `来源：${safeFailure.diagnostic.source}`,
      ...(safeFailure.diagnostic.rawCode === null
        ? []
        : [`原始代码：${safeFailure.diagnostic.rawCode}`]),
      ...(safeFailure.diagnostic.rawMessage === null
        ? []
        : [`原始说明：${safeFailure.diagnostic.rawMessage}`]),
      ...(safeFailure.diagnostic.rawAction === null
        ? []
        : [`原始建议：${safeFailure.diagnostic.rawAction}`]),
    );
  }
  return lines.join("\n");
}

export function historicalFailureLabel(failure: AppFailure): string | null {
  const historical = historicalFailure(failure);
  if (!historical) return null;
  return historical.occurredAtMs === null
    ? "历史记录"
    : `历史记录 · ${new Date(historical.occurredAtMs).toLocaleString("zh-CN")}`;
}

function historicalFailure(failure: AppFailure): { code: string; occurredAtMs: number | null } | null {
  if (!Object.prototype.hasOwnProperty.call(failure, "occurredAtMs")) return null;
  const value = failure as AppFailure & { occurredAtMs?: unknown };
  const code = typeof value.code === "string"
    && value.code.length <= 256
    && /^[A-Za-z0-9_-]+$/u.test(value.code)
    ? value.code
    : "historical_failure";
  const occurredAtMs = typeof value.occurredAtMs === "number"
    && Number.isSafeInteger(value.occurredAtMs)
    && value.occurredAtMs >= 0
    && value.occurredAtMs <= 8_640_000_000_000_000
    ? value.occurredAtMs
    : null;
  return { code, occurredAtMs };
}

export function commandErrorMessage(code: string): string | null {
  switch (code) {
    case "operation_outcome_unknown":
      return "操作结果尚未确认，请先核验原对话或目标文件，避免重复操作。";
    case "runtime_request_failed":
    case "request_failed":
      return "Cata 请求失败，请重试。";
    case "network_unavailable":
    case "runtime_degraded":
      return "Cata 本地服务暂时不可用，正在重连。";
    case "account_required":
      return "请重新登录 Cata。";
    case "invite_required":
      return "请先激活 Cata 账户。";
    case "points_exhausted":
      return "当前账户的使用额度已用完。";
    case "quota_unavailable":
      return "暂时无法确认账户的剩余使用额度。";
    case "capability_catalog_unavailable":
      return "私有技能列表暂时不可用，其他功能仍可使用。";
    case "interaction_not_pending":
      return "该交互已结束，请刷新当前对话。";
    case "history_rerun_in_progress":
      return "该对话正在创建历史副本，请稍候。";
    case "history_fork_not_resettable":
      return "副本仍有进行中的任务，已保留副本但未重新执行。";
    case "history_message_not_found":
      return "所选历史消息已不存在，请刷新后重试。";
    case "history_message_ambiguous":
      return "无法安全定位所选历史消息，请刷新后重试。";
    case "history_message_invalid":
      return "该历史消息无法重新执行。";
    case "history_turn_in_progress":
      return "请等待当前任务结束后再创建历史副本。";
    case "ppt_pro_skill_unavailable":
      return "PPT Pro 技能当前不可用。请退出登录后重新登录再试——技能授权是在登录时确定的。";
    case "ppt_pro_unavailable":
      return "PPT Pro 暂时不可用，请重启 Cata 后重试。";
    case "model_unavailable":
      return "PPT Pro 使用的模型当前不可用，请稍后重试。";
    case "template_not_found":
      return "所选 PPT 模板已不存在，请刷新模板库后重新选择。";
    case "ppt_pro_start_failed":
    case "ppt_pro_input_copy_failed":
      return "PPT Pro 无法准备本次输入，请确认参考文件仍然存在后重试。";
    case "ppt_pro_model_reserved":
    case "ppt_pro_model_locked":
    case "ppt_pro_model_invalid":
      return "该模型专供 PPT Pro 使用，请从 PPT Pro 入口新建对话。";
    default:
      return null;
  }
}
