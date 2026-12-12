// Boundary: Workbench Renderer deliverable model; pure derivation over Thread and Artifact resources.

import type { ArtifactResource, ThreadResource, TurnResource } from "../../local-backend/contracts";
import {
  localFilePathsInMarkdown,
  normalizePathForMatch,
} from "../files/file-link";
import { fileNameFromPath } from "../preview/preview-format";

export type ArtifactPreviewKind = "text" | "image" | "pdf" | "unsupported";

/**
 * A deliverable is a file the assistant linked in its reply — nothing more is inferred.
 *
 * `base_instructions.md` makes this a contract: every finished file is written as a markdown link
 * to its absolute path, and scratch files, intermediate outputs and files it merely read are left
 * unlinked. So the links ARE the list, and there is no "intermediate artifact" tier to sort out.
 */
export interface Deliverable {
  /** Absolute path exactly as the assistant wrote it. Drives preview and the file-action menu. */
  path: string;
  /** Comparable form of `path`: the dedupe key, and the key an artifact is matched on. */
  key: string;
  name: string;
  turnId: string;
  /** A legacy frozen copy, when one exists. Current deliverables need only the linked live path. */
  artifact?: ArtifactResource;
}

export interface DeliverableTurnGroup {
  turnId: string;
  /** 1-based position of the turn in the thread, so the heading reads as 第 N 轮 rather than a raw id. */
  turnNumber: number;
  deliverables: Deliverable[];
}

export function artifactCatalogRefreshKey(thread: ThreadResource | undefined): string {
  return thread?.turns.map((turn) => {
    const materialProgress = turn.items
      .filter((item) => (
        item.kind !== "userMessage"
        && item.kind !== "agentMessage"
        && item.kind !== "reasoning"
      ))
      .map((item) => [
        item.id,
        item.kind,
        item.state,
        item.activityStatus ?? "",
        item.resultAvailable ? "result" : "",
        item.savedPath ?? "",
      ].join(":"))
      .join(",");
    return `${turn.id}:${turn.state}:${materialProgress}`;
  }).join("|") ?? "";
}

export function artifactsForThread(
  artifacts: ArtifactResource[],
  threadId: string,
): ArtifactResource[] {
  return artifacts
    .filter((artifact) => artifact.provenance.threadId === threadId)
    .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
}

/** The files the assistant linked in one turn, in the order it linked them. */
export function deliverablesForTurn(
  turn: TurnResource,
  artifacts: ArtifactResource[] = [],
): Deliverable[] {
  const deliverables: Deliverable[] = [];
  const seen = new Set<string>();
  for (const item of turn.items) {
    if (item.kind !== "agentMessage" || !item.text) continue;
    for (const path of localFilePathsInMarkdown(item.text)) {
      const key = normalizePathForMatch(path);
      if (seen.has(key)) continue;
      seen.add(key);
      deliverables.push({
        artifact: matchArtifact(key, artifacts, turn.id),
        key,
        name: fileNameFromPath(path),
        path,
        turnId: turn.id,
      });
    }
  }
  return deliverables;
}

/**
 * Every file the assistant linked across the thread, newest turn first.
 *
 * A path linked in several turns belongs to the LAST turn that linked it — the user wants the
 * current version of 报告.docx once, not one row per revision.
 */
export function deliverableGroupsForThread(
  thread: ThreadResource | undefined,
  artifacts: ArtifactResource[] = [],
): DeliverableTurnGroup[] {
  const turns = thread?.turns ?? [];
  const byTurn = turns.map((turn, index) => ({
    turnId: turn.id,
    turnNumber: index + 1,
    deliverables: deliverablesForTurn(turn, artifacts),
  }));
  const latestTurnForKey = new Map<string, string>();
  for (const group of byTurn) {
    for (const deliverable of group.deliverables) {
      latestTurnForKey.set(deliverable.key, group.turnId);
    }
  }
  return byTurn
    .map((group) => ({
      ...group,
      deliverables: group.deliverables.filter(
        (deliverable) => latestTurnForKey.get(deliverable.key) === group.turnId,
      ),
    }))
    .filter((group) => group.deliverables.length > 0)
    .reverse();
}

/**
 * Finds a legacy frozen copy for this turn's linked path. The assistant writes an absolute path
 * while the artifact records a workspace-relative one, so a citation matches when it ends with
 * that relative path; a bare filename match covers a citation written from a different root.
 *
 * Deliberately scoped to the SAME turn. Borrowing an earlier snapshot could describe a version that
 * no longer exists. No match simply means no frozen copy, and the row uses the live linked path.
 */
function matchArtifact(
  key: string,
  artifacts: ArtifactResource[],
  turnId: string,
): ArtifactResource | undefined {
  let best: { artifact: ArtifactResource; score: number } | undefined;
  for (const artifact of artifacts) {
    if (artifact.provenance.turnId !== turnId) continue;
    const relative = normalizePathForMatch(artifact.sourceRelativePath || artifact.name);
    const name = normalizePathForMatch(artifact.name);
    const path = key === relative || key.endsWith(`/${relative}`);
    const filename = key === name || key.endsWith(`/${name}`);
    if (!path && !filename) continue;
    // Prefer a path match over a bare-name match, and a complete capture over a truncated one.
    const score = (path ? 2 : 0) + (artifact.completionStatus === "complete" ? 1 : 0);
    if (!best || score > best.score) best = { artifact, score };
  }
  return best?.artifact;
}

export function previewKind(mimeType: string): ArtifactPreviewKind {
  if (mimeType.startsWith("text/") || mimeType === "application/json") return "text";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType === "application/pdf") return "pdf";
  return "unsupported";
}
