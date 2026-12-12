export type MicrophonePermissionResult =
  | { status: "granted" }
  | { status: "denied" | "restricted" | "unknown" };

export async function requestMicrophoneAccess(): Promise<MicrophonePermissionResult> {
  const result = await window.catalystDesktop.requestMicrophoneAccess();
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "microphone_permission_request_failed",
    message: "The microphone permission request failed.",
    action: "Check system microphone permissions and retry.",
  });
  return result;
}

export async function openMicrophoneSettings(): Promise<void> {
  const result = await window.catalystDesktop.openMicrophoneSettings();
  if (isNativeFailureResult(result)) throw nativeOperationError(result, {
    code: "microphone_settings_open_failed",
    message: "The microphone settings could not be opened.",
    action: "Open system settings manually and check microphone access.",
  });
}
import { isNativeFailureResult, nativeOperationError } from "./native-failure";
