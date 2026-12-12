import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";

/** The Local Backend's code for "signed in, but this account still needs an invite code". */
export const INVITE_REQUIRED_CODE = "invite_required";

const FALLBACK_FAILURE: AppFailure = {
  status: null,
  code: "request_failed",
  message: "请求失败，请重试。",
  action: "请重试；如持续发生，请复制问题详情联系支持。",
  retryable: null,
  diagnostic: null,
};

const ACCOUNT_FAILURE_COPY: Record<string, Pick<AppFailure, "message" | "action">> = {
  runtime_timeout: {
    message: "账户请求超时。",
    action: "请检查网络后重试；若已完成邮箱验证或密码重设，请尝试登录。",
  },
  invalid_credentials: {
    message: "邮箱或密码不正确。",
    action: "请检查邮箱和密码后重试。",
  },
  invalid_or_expired_code: {
    message: "验证码无效或已过期。",
    action: "请重新输入，或获取新的验证码。",
  },
  account_rate_limited: {
    message: "操作过于频繁，请稍后再试。",
    action: "请等待片刻后重试。",
  },
  account_changed: {
    message: "账户状态刚刚发生变化。",
    action: "请刷新后重试。",
  },
  activation_incomplete: {
    message: "账户激活尚未完成。",
    action: "请重新获取验证码后重试；如持续发生，请联系支持。",
  },
  registration_conflict: {
    message: "该邮箱已注册，请直接登录。",
    action: "请使用已有账户登录。",
  },
  invite_invalid: {
    message: "邀请码无效。",
    action: "请检查邀请码后重试。",
  },
  invite_expired: {
    message: "邀请码已过期。",
    action: "请申请新的邀请码。",
  },
  invite_redeemed: {
    message: "邀请码已被使用。",
    action: "请使用已激活的账户登录。",
  },
  invite_required: {
    message: "账户尚未激活，请输入邀请码完成激活。",
    action: "请输入邀请码完成激活。",
  },
  account_revoked: {
    message: "此账户或设备已被撤销。",
    action: "请联系 Cata 管理员。",
  },
  account_required: {
    message: "需要登录 Cata 账户。",
    action: "请登录后重试。",
  },
  auth_server_unavailable: {
    message: "Cata 身份验证服务暂时不可用。",
    action: "请检查网络后重试；若已完成邮箱验证或密码重设，请尝试登录。",
  },
  authorization_denied: {
    message: "Cata 账户授权被拒绝。",
    action: "请检查账户访问权限或联系 Cata 支持。",
  },
};

/** Localizes known account failures without discarding the approved diagnostic. */
export function accountFailure(error: unknown): AppFailure {
  const failure = toAppFailure(error, FALLBACK_FAILURE);
  const copy = ACCOUNT_FAILURE_COPY[failure.code];
  return copy
    ? { ...failure, ...copy, diagnostic: null }
    : { ...FALLBACK_FAILURE, status: failure.status };
}

export function isInviteRequiredFailure(failure: AppFailure): boolean {
  return failure.code === INVITE_REQUIRED_CODE;
}
