import type {
  InteractionResponse,
  PendingInteraction,
  ThreadResource,
} from "../../../local-backend/contracts";
import type { MeetingJobResource } from "../../../local-backend/meeting";
import { ConversationTimeline } from "../../conversation/ConversationTimeline";
import { projectMeetingJobThread } from "./meeting-job-thread";

export function MeetingJobTimeline({
  interactions,
  job,
  onRespond,
  showReasoning,
  thread,
}: {
  interactions: PendingInteraction[];
  job: MeetingJobResource;
  onRespond(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void>;
  showReasoning: boolean;
  thread?: ThreadResource;
}) {
  const turnIds = new Set(job.turnIds);
  const jobInteractions = interactions.filter((interaction) => (
    interaction.threadId === job.threadId
    && interaction.turnId !== undefined
    && turnIds.has(interaction.turnId)
  ));
  return (
    <div className="meeting-job-timeline">
      <ConversationTimeline
        interactions={jobInteractions}
        onRespond={onRespond}
        showReasoning={showReasoning}
        surface="main"
        thread={projectMeetingJobThread(thread, job.turnIds)}
      />
    </div>
  );
}
