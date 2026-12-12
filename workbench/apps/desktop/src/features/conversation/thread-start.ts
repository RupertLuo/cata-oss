import type {
  PermissionSettingsResource,
  PlacementTarget,
  ReasoningEffort,
  SkillReference,
  ThreadStartOrigin,
  ThreadStartRequest,
} from "../../local-backend/contracts";
import type { ReadyModelSelection } from "../../state/workbench-store";

export function createThreadStartRequest(
  skills: SkillReference[],
  model: ReadyModelSelection,
  initialPlacement: PlacementTarget,
  reasoningEffort: ReasoningEffort,
  permissions?: PermissionSettingsResource & { approvalsReviewer?: ThreadStartRequest["approvalsReviewer"] },
  origin: ThreadStartOrigin = { type: "standard" },
): ThreadStartRequest {
  return {
    ephemeral: false,
    model: model.modelId,
    modelProvider: model.modelProvider,
    approvalPolicy: permissions?.approvalPolicy ?? "never",
    approvalsReviewer: permissions?.approvalsReviewer ?? "user",
    sandbox: permissions?.sandbox ?? "dangerFullAccess",
    reasoningEffort,
    threadSource: encodeThreadSource(origin),
    skills,
    initialPlacement,
  };
}

export function encodeThreadSource(origin: ThreadStartOrigin): string {
  if (origin.type === "standard") return "catalyst:standard";
  return `catalyst:${origin.type}:${origin.launcherId}`;
}
