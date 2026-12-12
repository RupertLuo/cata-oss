import {
  parseEvidenceReference,
  type EvidenceReference,
} from "./evidence-reference";

interface MarkdownNode {
  type: string;
  lang?: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

/** Group only consecutive validated fences. Prose, invalid JSON and code remain in place. */
export const remarkEvidenceGroups = () => (tree: unknown) => {
  const visit = (parent: MarkdownNode) => {
    if (!parent.children) return;
    const children: MarkdownNode[] = [];
    let references: EvidenceReference[] = [];
    const flush = () => {
      if (!references.length) return;
      children.push({
        type: "evidenceGroup",
        data: {
          hName: "div",
          hProperties: { "data-evidence-group": JSON.stringify(references) },
        },
        children: [],
      });
      references = [];
    };
    for (const node of parent.children) {
      const evidence =
        node.type === "code" && node.lang === "cata-evidence"
          ? parseEvidenceReference(node.value ?? "")
          : null;
      if (evidence) references.push(evidence);
      else {
        flush();
        visit(node);
        children.push(node);
      }
    }
    flush();
    parent.children = children;
  };
  visit(tree as MarkdownNode);
};

export function evidenceSourceKey(evidence: EvidenceReference): string {
  const source = evidence.source;
  return source.type === "artifact"
    ? JSON.stringify([source.type, source.path, source.digest])
    : JSON.stringify([source.type, source.url]);
}

export function groupEvidenceSources(references: EvidenceReference[]) {
  const groups = new Map<string, EvidenceReference[]>();
  for (const evidence of references) {
    const key = evidenceSourceKey(evidence);
    const group = groups.get(key) ?? [];
    group.push(evidence);
    groups.set(key, group);
  }
  return [...groups].map(([key, citations]) => ({ key, citations }));
}
