import type { EvidenceReference } from "./evidence-reference";
import { createCalculationPreviewTicket } from "./calculation-preview-ticket";
import { getEvidenceHost } from "../../platform/evidence-host";

/** Only the host can turn a model reference into an immutable, digest-checked snapshot. */
export async function resolveEvidencePreview(
  evidence: EvidenceReference,
  threadId: string,
) {
  const host = getEvidenceHost();
  if (evidence.source.type !== "artifact" || !host)
    throw new Error("Evidence snapshot unavailable");
  const source = await host.resolve(threadId, {
    version: 1,
    path: evidence.source.path,
    digest: evidence.source.digest,
  });
  if (source.digest !== evidence.source.digest || !source.path)
    throw new Error("Evidence snapshot identity mismatch");
  if (evidence.calculation)
    return {
      source,
      path: createCalculationPreviewTicket(evidence, threadId, source.path),
    };
  const anchor = {
    sourcePath: evidence.source.path,
    title: evidence.title,
    quote: evidence.quote,
    page: evidence.source.page,
    table: evidence.source.table,
    digest: source.digest,
  };
  return {
    source,
    path: `${source.path}#cata-evidence=${encodeURIComponent(JSON.stringify(anchor))}`,
  };
}
