import type { ItemResource } from "../../local-backend/contracts";

const GENERATED_IMAGE_TOKEN_PREFIX = "__catalyst_generated_image__/";

export interface GeneratedImageDescriptor {
  id: string;
  description: string;
  savedPath?: string;
}

export interface TurnImagePresentation {
  imagesByAgentItemId: ReadonlyMap<string, GeneratedImageDescriptor[]>;
  embeddedImageItemIds: ReadonlySet<string>;
  generatedImageViewItemIds: ReadonlySet<string>;
}

interface MarkdownNode {
  type: string;
  url?: string;
  value?: string;
  children?: MarkdownNode[];
}

export interface GeneratedImageMarkdownPresentation {
  imageByToken: ReadonlyMap<string, GeneratedImageDescriptor>;
  remarkPlugin: () => (tree: unknown) => void;
  visibleCopyText: string;
}

export function associateGeneratedImages(
  items: readonly ItemResource[],
): TurnImagePresentation {
  const pending: GeneratedImageDescriptor[] = [];
  const imagesByAgentItemId = new Map<string, GeneratedImageDescriptor[]>();
  const embeddedImageItemIds = new Set<string>();
  const generatedImageViewItemIds = new Set<string>();

  for (const item of items) {
    if (item.kind === "imageGeneration" && item.state === "completed") {
      pending.push({
        id: item.id,
        description: item.text?.trim() || "生成的图片",
        savedPath: item.savedPath,
      });
      continue;
    }
    if (item.kind === "imageView" && item.text) {
      const viewedBasename = portableBasename(item.text);
      if (pending.some((image) => image.savedPath
        && portableBasename(image.savedPath) === viewedBasename)) {
        generatedImageViewItemIds.add(item.id);
      }
      continue;
    }
    if (item.kind === "agentMessage" && pending.length > 0) {
      const images = pending.splice(0);
      imagesByAgentItemId.set(item.id, images);
      images.forEach((image) => embeddedImageItemIds.add(image.id));
    }
  }

  return { imagesByAgentItemId, embeddedImageItemIds, generatedImageViewItemIds };
}

export function presentAgentMessage(
  source: string,
  images: readonly GeneratedImageDescriptor[],
): GeneratedImageMarkdownPresentation {
  const queues = new Map<string, GeneratedImageDescriptor[]>();
  const imageByToken = new Map<string, GeneratedImageDescriptor>();

  for (const image of images) {
    imageByToken.set(generatedImageToken(image), image);
    if (!image.savedPath) continue;
    const basename = portableBasename(image.savedPath);
    queues.set(basename, [...(queues.get(basename) ?? []), image]);
  }

  const basenames = new Set(queues.keys());
  const remarkPlugin = () => (unknownTree: unknown) => {
    const tree = unknownTree as MarkdownNode;
    const consumed = new Set<string>();
    const visit = (node: MarkdownNode) => {
      if (node.type === "image" && node.url) {
        const image = queues.get(portableBasename(node.url))
          ?.find((entry) => !consumed.has(entry.id));
        if (image) {
          consumed.add(image.id);
          node.url = generatedImageToken(image);
        }
      }
      if (!node.children) return;
      node.children = stripGeneratedPathChildren(node.children, basenames);
      node.children.forEach(visit);
    };

    visit(tree);
    tree.children ??= [];
    for (const image of images) {
      if (consumed.has(image.id)) continue;
      tree.children.push({
        type: "paragraph",
        children: [{ type: "image", url: generatedImageToken(image) }],
      });
    }
  };

  const paragraphs = source.split(/\n\s*\n/);
  const visibleCopyText = paragraphs
    .filter((paragraph, index) => {
      if (/^\s*!\[[^\]]*\]\([^)]*\)\s*$/.test(paragraph)
        && [...basenames].some((basename) => paragraph.includes(basename))) return false;
      if (isGeneratedSaveMarker(paragraph)
        && isGeneratedPath(paragraphs[index + 1] ?? "", basenames)) return false;
      if (isGeneratedPath(paragraph, basenames)) {
        return !isGeneratedSavePathParagraph(paragraph, basenames)
          && !isGeneratedPathOnly(paragraph, basenames);
      }
      return true;
    })
    .join("\n\n")
    .trim();

  return { imageByToken, remarkPlugin, visibleCopyText };
}

export function isBrowserRenderableImageSource(src: string | undefined): boolean {
  return Boolean(src && /^(https?:|data:image\/|blob:)/i.test(src));
}

function generatedImageToken(image: GeneratedImageDescriptor): string {
  return `${GENERATED_IMAGE_TOKEN_PREFIX}${encodeURIComponent(image.id)}`;
}

function portableBasename(value: string): string {
  const decoded = (() => {
    try {
      return decodeURI(value);
    } catch {
      return value;
    }
  })();
  const withoutQuery = decoded.split(/[?#]/, 1)[0];
  return withoutQuery.split(/[\\/]/).pop() ?? withoutQuery;
}

function nodeText(node: MarkdownNode): string {
  return node.value ?? node.children?.map(nodeText).join("") ?? "";
}

function isGeneratedSavePathParagraph(
  value: string,
  basenames: ReadonlySet<string>,
): boolean {
  return isGeneratedSaveMarker(value) && isGeneratedPath(value, basenames);
}

function isGeneratedSaveMarker(value: string): boolean {
  return /(?:图片.*保存|保存至|saved (?:to|at))/i.test(value);
}

function isGeneratedPath(value: string, basenames: ReadonlySet<string>): boolean {
  return /generated_images[\\/]/.test(value)
    && [...basenames].some((basename) => value.includes(basename));
}

function isGeneratedPathOnly(value: string, basenames: ReadonlySet<string>): boolean {
  const trimmed = value.trim().replace(/^`|`$/g, "");
  return isGeneratedPath(trimmed, basenames)
    && /^(?:file:\/\/\/|\/|[A-Za-z]:[\\/])/.test(trimmed)
    && basenames.has(portableBasename(trimmed));
}

function stripGeneratedPathChildren(
  children: MarkdownNode[],
  basenames: ReadonlySet<string>,
): MarkdownNode[] {
  const kept: MarkdownNode[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const text = child.type === "paragraph" ? nodeText(child) : "";
    const next = children[index + 1];
    const nextText = next?.type === "paragraph" ? nodeText(next) : "";
    if (isGeneratedSaveMarker(text) && isGeneratedPathOnly(nextText, basenames)) {
      index += 1;
      continue;
    }
    if (isGeneratedSavePathParagraph(text, basenames)
      || isGeneratedPathOnly(text, basenames)) continue;
    kept.push(child);
  }
  return kept;
}
