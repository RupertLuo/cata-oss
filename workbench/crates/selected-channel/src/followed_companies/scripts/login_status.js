() => {
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const title = normalize(document.title);
  const text = normalize(document.body?.textContent).slice(0, 200000);
  const captcha = Boolean(document.querySelector("#captcha, [class*='captcha'], [class*='verify'], [class*='challenge']"))
    || /用户验证|真人验证|安全验证|完成验证|captcha|challenge/i.test(`${title} ${text}`);
  const rateLimited = /访问过于频繁|操作频繁|请求频繁|稍后再试|rate.?limit/i.test(text);
  // Authenticated markers first. A logged-in QCC page still contains stray
  // links whose href includes "login" (footer, MCP auth, hidden switch-account
  // menus), so login-link heuristics must never override real user-session
  // markers. Broadened to the current header layout (avatar / vip / message
  // badge / user menu), plus authenticated-only text in the account dropdown.
  const authenticated = Boolean(document.querySelector(
    "[data-qcc-authenticated='true']"
    + ", a[href*='/user/center'], a[href*='/user/'], a[href*='usercenter'], a[href*='/user_center']"
    + ", [class*='user-avatar'], [class*='header-user'], [class*='user-info'], [class*='userinfo']"
    + ", [class*='header'] [class*='avatar'], [class*='nav'] [class*='avatar']"
    + ", [class*='logout'], [class*='vip'], [class*='member-center'], [class*='message-badge']",
  ))
    || /退出登录|个人中心|我的企业|账号设置|我的关注|会员中心|个人主页/.test(text);
  // Logged out only when there is a clear login prompt AND no authenticated
  // markers — a stray login link on an authenticated page is not a logout.
  const loginPrompt = Boolean(document.querySelector(
    "a[href*='user_login'], a[href*='/login'], a[href*='sign-in'], [data-qcc-login]",
  ))
    || /请登录|登录后查看|登录\/注册|立即登录|请先登录/.test(text);
  const loggedOut = loginPrompt && !authenticated;
  const state = captcha
    ? "captcha"
    : rateLimited
      ? "rate_limited"
      : authenticated
        ? "logged_in"
        : loggedOut
          ? "logged_out"
          : "unknown";
  return {
    origin: String(location.origin || "").slice(0, 200),
    state,
  };
}
