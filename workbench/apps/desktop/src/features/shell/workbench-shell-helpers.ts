import type {
  DataHealthResource,
  MeetingTranscriptionResource,
  TurnAttachment,
} from "../../local-backend/contracts";
export {
  commandErrorMessage,
  localizedCommandFailure,
} from "../../presentation/customer-error";
export { defaultAutomationDraft } from "../automations/binding";

export function copyTurnAttachment(attachment: TurnAttachment): TurnAttachment {
  return {
    ...attachment,
    files: attachment.files?.map(copyTurnAttachment),
  };
}

export function meetingControlsActive(resource: MeetingTranscriptionResource): boolean {
  return resource.state === "starting"
    || resource.state === "recording"
    || resource.state === "paused"
    || resource.state === "stopping"
    || resource.state === "transcribing";
}

const QUARANTINED_DOMAIN_LABELS: Record<string, string> = {
  automations: "自动化",
  meeting: "会议",
  settings: "设置",
  todos: "待办",
  transferStation: "中转站",
};

export interface QuarantinedDataNotice {
  id: string;
  labels: string[];
}

/** Summarizes rebuilt stores without exposing internal file paths in the global banner. */
export function quarantinedDataNotice(
  dataHealth: DataHealthResource | null,
): QuarantinedDataNotice | null {
  const entries = (dataHealth?.databases ?? [])
    .filter((database) => database.status === "rebuilt" && database.reason)
    .map((database) => ({
      domain: database.domain,
      label: QUARANTINED_DOMAIN_LABELS[database.domain] ?? database.domain,
      reason: database.reason!,
  }))
    .sort((left, right) => left.domain.localeCompare(right.domain));
  if (entries.length === 0) return null;
  return {
    id: `v1-${entries.map((entry) => `${entry.domain}:${entry.reason.split(/[\\/]/u).at(-1)}`).join("|")}`,
    labels: entries.map((entry) => entry.label),
  };
}

export function unavailableDataLocations(
  dataHealth: DataHealthResource | null,
): Array<{ domain: string; label: string }> {
  return (dataHealth?.databases ?? []).flatMap((database) => {
    if (database.status !== "unavailable" || !database.reason) return [];
    return [{
      domain: database.domain,
      label: QUARANTINED_DOMAIN_LABELS[database.domain] ?? database.domain,
    }];
  });
}
