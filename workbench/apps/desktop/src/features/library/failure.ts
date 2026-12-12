import { toAppFailure } from "../../local-backend/app-failure";
export function libraryFailure(error: unknown) {
  return toAppFailure(error, {
    status: null,
    code: "library_operation_failed",
    message: "资料库操作未完成。",
    action: "请稍后重试。",
    retryable: true,
    diagnostic: null,
  });
}
