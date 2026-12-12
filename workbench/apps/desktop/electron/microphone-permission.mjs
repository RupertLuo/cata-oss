export async function requestMicrophoneAccess({ platform, getStatus, ask, reportFailure }) {
  if (platform !== "darwin") return { status: "granted" };
  try {
    const status = getStatus();
    if (status === "granted") return { status: "granted" };
    if (status === "not-determined") {
      return { status: await ask() ? "granted" : "denied" };
    }
    if (status === "denied" || status === "restricted") return { status };
    return { status: "unknown" };
  } catch (error) {
    return {
      status: "failed",
      ...(reportFailure?.(error) ?? { code: "microphone_permission_request_failed" }),
    };
  }
}

export function microphoneSettingsUrl(platform) {
  return platform === "darwin"
    ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
    : null;
}
