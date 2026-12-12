import type { ItemResource, ThreadResource, TurnResource } from "../local-backend/contracts";

// A sparse read omitting origin does not reclassify a known conversation.
// Callers must discard previous resources when the account/service authority changes.
export function preserveThreadOrigin<T extends { id: string; threadSource?: string }>(
  previous: { id: string; threadSource?: string } | undefined,
  incoming: T,
): T {
  return previous?.id === incoming.id
    && incoming.threadSource === undefined
    && previous.threadSource !== undefined
    ? { ...incoming, threadSource: previous.threadSource }
    : incoming;
}

export function sameConversationItem(left: ItemResource, right: ItemResource): boolean {
  return left.id === right.id
    && left.kind === right.kind
    && left.state === right.state
    && left.text === right.text
    && left.command === right.command
    && left.cwd === right.cwd
    && left.output === right.output
    && left.exitCode === right.exitCode
    && left.inputSummary === right.inputSummary
    && left.errorMessage === right.errorMessage
    && left.terminalInteractionCount === right.terminalInteractionCount
    && left.toolNamespace === right.toolNamespace
    && left.toolName === right.toolName
    && left.toolSuccess === right.toolSuccess
    && left.webSearchAction === right.webSearchAction
    && left.webSearchUrl === right.webSearchUrl
    && left.webSearchPattern === right.webSearchPattern
    && left.durationMs === right.durationMs
    && left.activityStatus === right.activityStatus
    && left.savedPath === right.savedPath
    && left.resultAvailable === right.resultAvailable
    && left.diagnosticCode === right.diagnosticCode
    && sameStrings(left.webSearchQueries, right.webSearchQueries)
    && sameStrings(left.reasoningSummary, right.reasoningSummary)
    && sameStrings(left.reasoningContent, right.reasoningContent)
    && sameStrings(left.progressMessages, right.progressMessages)
    && sameDetails(left.details, right.details)
    && sameFileChanges(left.fileChanges, right.fileChanges);
}

export function reconcileThreadResource(
  previous: ThreadResource | undefined,
  incoming: ThreadResource,
): ThreadResource {
  if (!previous || previous.id !== incoming.id) return incoming;
  incoming = preserveThreadOrigin(previous, incoming);
  const normalizedIncoming = incoming.reasoningEffort === undefined
    && previous.reasoningEffort !== undefined
    ? { ...incoming, reasoningEffort: previous.reasoningEffort }
    : incoming;
  const previousTurns = new Map(previous.turns.map((turn) => [turn.id, turn]));
  const turns = normalizedIncoming.turns
    .map((turn) => reconcileTurn(previousTurns.get(turn.id), turn));
  const turnsMatchPrevious = turns.length === previous.turns.length
    && turns.every((turn, index) => turn === previous.turns[index]);
  if (
    turnsMatchPrevious
    && previous.name === normalizedIncoming.name
    && previous.preview === normalizedIncoming.preview
    && previous.ephemeral === normalizedIncoming.ephemeral
    && previous.modelProvider === normalizedIncoming.modelProvider
    && previous.model === normalizedIncoming.model
    && previous.reasoningEffort === normalizedIncoming.reasoningEffort
    && previous.cwd === normalizedIncoming.cwd
    && previous.threadSource === normalizedIncoming.threadSource
    && previous.updatedAt === normalizedIncoming.updatedAt
    && previous.recencyAt === normalizedIncoming.recencyAt
  ) {
    return previous;
  }
  const turnsMatchIncoming = turns.length === normalizedIncoming.turns.length
    && turns.every((turn, index) => turn === normalizedIncoming.turns[index]);
  if (turnsMatchIncoming) return normalizedIncoming;
  return { ...normalizedIncoming, turns };
}

function reconcileTurn(previous: TurnResource | undefined, incoming: TurnResource): TurnResource {
  if (!previous || previous.id !== incoming.id) return incoming;
  const previousItems = new Map(previous.items.map((item) => [item.id, item]));
  const reconciledIncoming = incoming.items.map((item) => {
    const prior = previousItems.get(item.id);
    return prior && sameConversationItem(prior, item) ? prior : item;
  });
  const incomingIds = new Set(reconciledIncoming.map((item) => item.id));
  // Complete, settled history owns ordering; sparse snapshots still retain local activity.
  const items = incoming.state !== "inProgress"
    && previous.items.every((item) => incomingIds.has(item.id))
    ? reconciledIncoming
    : reconcileItems(previous.items, reconciledIncoming);
  const itemsUnchanged = items.length === previous.items.length
    && items.every((item, index) => item === previous.items[index]);
  if (
    itemsUnchanged
    && previous.state === incoming.state
    && previous.startedAt === incoming.startedAt
    && previous.completedAt === incoming.completedAt
    && previous.durationMs === incoming.durationMs
    && previous.errorMessage === incoming.errorMessage
  ) {
    return previous;
  }
  return { ...incoming, items };
}

function reconcileItems(
  previous: ItemResource[],
  incoming: ItemResource[],
): ItemResource[] {
  const incomingById = new Map(incoming.map((item) => [item.id, item]));
  const consumedIncomingIds = new Set<string>();
  const merged = previous.flatMap((item) => {
    const authoritative = incomingById.get(item.id);
    if (authoritative) {
      consumedIncomingIds.add(authoritative.id);
      return [authoritative];
    }
    if (isMessageItem(item) && item.text) {
      const equivalent = incoming.find((candidate) => (
        !consumedIncomingIds.has(candidate.id)
        && candidate.kind === item.kind
        && candidate.text === item.text
      ));
      if (equivalent) {
        consumedIncomingIds.add(equivalent.id);
        return [equivalent];
      }
    }
    return [item];
  });
  const seen = new Set(merged.map((item) => item.id));
  return [...merged, ...incoming.filter((item) => !seen.has(item.id))];
}

function isMessageItem(item: ItemResource): boolean {
  return item.kind === "userMessage" || item.kind === "agentMessage";
}

function sameStrings(left: string[] | undefined, right: string[] | undefined): boolean {
  if (left === right) return true;
  const leftValues = left ?? [];
  const rightValues = right ?? [];
  return leftValues.length === rightValues.length
    && leftValues.every((value, index) => value === rightValues[index]);
}

function sameDetails(
  left: ItemResource["details"],
  right: ItemResource["details"],
): boolean {
  if (left === right) return true;
  const leftValues = left ?? [];
  const rightValues = right ?? [];
  return leftValues.length === rightValues.length
    && leftValues.every((value, index) => (
      value.label === rightValues[index]?.label && value.value === rightValues[index]?.value
    ));
}

function sameFileChanges(
  left: ItemResource["fileChanges"],
  right: ItemResource["fileChanges"],
): boolean {
  if (left === right) return true;
  const leftValues = left ?? [];
  const rightValues = right ?? [];
  return leftValues.length === rightValues.length
    && leftValues.every((value, index) => {
      const candidate = rightValues[index];
      return value.path === candidate?.path
        && value.kind === candidate.kind
        && value.diff === candidate.diff
        && value.movePath === candidate.movePath;
    });
}
