import type {
  ThreadMetadataListResource,
  ThreadSummaryListResource,
  ThreadSummaryResource,
} from "../../local-backend/contracts";
import type { CommandContext } from "./command-context";

const THREAD_HISTORY_PAGE_SIZE = 100;
const MAX_HYDRATED_THREADS = 50_000;

export async function listAllThreads(
  client: Pick<CommandContext["client"], "listThreads">,
  archived: boolean,
): Promise<ThreadSummaryListResource> {
  const data: ThreadSummaryResource[] = [];
  const seenCursors = new Set<string>();
  const seenThreadIds = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listThreads({
      archived,
      limit: THREAD_HISTORY_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    for (const thread of page.data) {
      if (seenThreadIds.has(thread.id)) {
        throw new Error("Thread history pagination returned a duplicate thread.");
      }
      seenThreadIds.add(thread.id);
      data.push(thread);
      if (data.length > MAX_HYDRATED_THREADS) {
        throw new Error("Thread history exceeds the bounded hydration limit.");
      }
    }
    if (page.nextCursor === null) break;
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("Thread history pagination repeated its cursor.");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  } while (true);
  return { representation: "summary.v1", data, nextCursor: null };
}

export async function listAllThreadMetadata(
  client: Pick<CommandContext["client"], "listThreadMetadata">,
  threadIds: string[],
): Promise<ThreadMetadataListResource> {
  const data: ThreadMetadataListResource["data"] = [];
  for (let offset = 0; offset < threadIds.length; offset += THREAD_HISTORY_PAGE_SIZE) {
    const page = await client.listThreadMetadata(
      threadIds.slice(offset, offset + THREAD_HISTORY_PAGE_SIZE),
    );
    data.push(...page.data);
  }
  return { data };
}
