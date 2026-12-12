import { describe, expect, it } from "vitest";

import type { ItemResource } from "../../local-backend/contracts";
import {
  associateGeneratedImages,
  isBrowserRenderableImageSource,
  presentAgentMessage,
} from "./generated-image-presentation";

type TestNode = {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  children?: TestNode[];
};

const item = (
  value: Partial<ItemResource> & Pick<ItemResource, "id" | "kind">,
): ItemResource => ({ state: "completed", ...value } as ItemResource);
const text = (value: string): TestNode => ({ type: "text", value });
const inlineCode = (value: string): TestNode => ({ type: "inlineCode", value });
const image = (url: string, alt: string): TestNode => ({ type: "image", url, alt });
const paragraph = (...children: TestNode[]): TestNode => ({ type: "paragraph", children });
const markdownTreeForTest = (
  children: TestNode[],
  plugin: () => (tree: unknown) => void,
): TestNode => {
  const tree: TestNode = { type: "root", children };
  plugin()(tree);
  return tree;
};
const walk = (node: TestNode): TestNode[] => [
  node,
  ...(node.children ?? []).flatMap(walk),
];
const treeImageUrls = (tree: TestNode): string[] => walk(tree)
  .filter((node) => node.type === "image")
  .flatMap((node) => node.url ? [node.url] : []);
const treeText = (tree: TestNode): string => walk(tree)
  .flatMap((node) => node.value ? [node.value] : [])
  .join("");

describe("associateGeneratedImages", () => {
  it("associates completed images with the next agent message in generation order", () => {
    const result = associateGeneratedImages([
      item({ id: "image-1", kind: "imageGeneration", savedPath: "/generated/one.png" }),
      item({ id: "view-1", kind: "imageView", text: "/generated/one.png" }),
      item({ id: "image-2", kind: "imageGeneration", savedPath: "/generated/two.png" }),
      item({ id: "agent-1", kind: "agentMessage", text: "done" }),
    ]);

    expect(result.imagesByAgentItemId.get("agent-1")?.map((entry) => entry.id))
      .toEqual(["image-1", "image-2"]);
    expect([...result.embeddedImageItemIds]).toEqual(["image-1", "image-2"]);
    expect([...result.generatedImageViewItemIds]).toEqual(["view-1"]);
  });

  it("leaves streaming and unconsumed completed images standalone", () => {
    const result = associateGeneratedImages([
      item({ id: "streaming", kind: "imageGeneration", state: "streaming" }),
      item({ id: "completed", kind: "imageGeneration", savedPath: "/generated/out.png" }),
    ]);

    expect(result.imagesByAgentItemId.size).toBe(0);
    expect(result.embeddedImageItemIds.size).toBe(0);
  });
});

describe("presentAgentMessage", () => {
  const images = [{
    id: "image-1",
    description: "湖泊",
    savedPath: "/private/generated_images/thread/functions_image_gen__imagegen_2.png",
  }];

  it("replaces a generated basename and removes only its save-path paragraph", () => {
    const source = "已生成。\n\n![湖泊](functions_image_gen__imagegen_2.png)\n\n"
      + "图片已保存至：`/Users/.../generated_images/thread/functions_image_gen__imagegen_2.png`\n\n"
      + "保留 `src/example.png`。";
    const presentation = presentAgentMessage(source, images);
    const tree = markdownTreeForTest([
      paragraph(text("已生成。")),
      paragraph(image("functions_image_gen__imagegen_2.png", "湖泊")),
      paragraph(
        text("图片已保存至："),
        inlineCode("/Users/.../generated_images/thread/functions_image_gen__imagegen_2.png"),
      ),
      paragraph(text("保留 "), inlineCode("src/example.png"), text("。")),
    ], presentation.remarkPlugin);

    expect(treeImageUrls(tree)).toEqual(["__catalyst_generated_image__/image-1"]);
    expect(treeText(tree)).toContain("已生成。");
    expect(treeText(tree)).toContain("保留 src/example.png。");
    expect(treeText(tree)).not.toContain("generated_images/thread");
    expect(presentation.imageByToken.get("__catalyst_generated_image__/image-1"))
      .toEqual(images[0]);
    expect(presentation.visibleCopyText).toBe("已生成。\n\n保留 `src/example.png`。");
  });

  it("matches an absolute model-authored path through the same-turn descriptor", () => {
    const presentation = presentAgentMessage(
      "![湖泊](/private/generated_images/thread/functions_image_gen__imagegen_2.png)",
      images,
    );
    const tree = markdownTreeForTest([
      paragraph(image(
        "/private/generated_images/thread/functions_image_gen__imagegen_2.png",
        "湖泊",
      )),
    ], presentation.remarkPlugin);

    expect(treeImageUrls(tree)).toEqual(["__catalyst_generated_image__/image-1"]);
  });

  it("appends an unreferenced structured image", () => {
    const presentation = presentAgentMessage("已生成。", images);
    const tree = markdownTreeForTest(
      [paragraph(text("已生成。"))],
      presentation.remarkPlugin,
    );

    expect(treeImageUrls(tree)).toEqual(["__catalyst_generated_image__/image-1"]);
  });

  it("consumes duplicate basenames in order on every transformer invocation", () => {
    const duplicateImages = [
      { id: "first", description: "first", savedPath: "/one/result.png" },
      { id: "second", description: "second", savedPath: "/two/result.png" },
    ];
    const presentation = presentAgentMessage(
      "![a](result.png)\n\n![b](result.png)",
      duplicateImages,
    );
    const transform = () => markdownTreeForTest([
      paragraph(image("result.png", "a")),
      paragraph(image("result.png", "b")),
    ], presentation.remarkPlugin);

    expect(treeImageUrls(transform())).toEqual([
      "__catalyst_generated_image__/first",
      "__catalyst_generated_image__/second",
    ]);
    expect(treeImageUrls(transform())).toEqual([
      "__catalyst_generated_image__/first",
      "__catalyst_generated_image__/second",
    ]);
  });

  it("does not remove unrelated generated_images prose", () => {
    const presentation = presentAgentMessage(
      "文档提到了 generated_images/another.png，但不是保存提示。",
      images,
    );
    const tree = markdownTreeForTest([
      paragraph(text("文档提到了 generated_images/another.png，但不是保存提示。")),
    ], presentation.remarkPlugin);

    expect(treeText(tree)).toContain("generated_images/another.png");
  });

  it("removes a save marker followed by a standalone authoritative path", () => {
    const source = "新生成的图片保存在：\n\n"
      + "`/Users/name/Library/Application Support/Cata/generated_images/thread/functions_image_gen__imagegen_2.png`\n\n"
      + "可以继续编辑。";
    const presentation = presentAgentMessage(source, images);
    const tree = markdownTreeForTest([
      paragraph(text("新生成的图片保存在：")),
      paragraph(inlineCode(
        "/Users/name/Library/Application Support/Cata/generated_images/thread/functions_image_gen__imagegen_2.png",
      )),
      paragraph(text("可以继续编辑。")),
    ], presentation.remarkPlugin);

    expect(treeText(tree)).not.toContain("图片保存在");
    expect(treeText(tree)).not.toContain("/Users/name");
    expect(treeText(tree)).toContain("可以继续编辑。");
    expect(presentation.visibleCopyText).toBe("可以继续编辑。");
  });
});

it("allows web and data images but blocks local and relative browser requests", () => {
  expect(isBrowserRenderableImageSource("https://example.com/a.png")).toBe(true);
  expect(isBrowserRenderableImageSource("data:image/png;base64,cG5n")).toBe(true);
  expect(isBrowserRenderableImageSource("functions_image_gen__imagegen_2.png")).toBe(false);
  expect(isBrowserRenderableImageSource("/Users/name/generated.png")).toBe(false);
  expect(isBrowserRenderableImageSource("file:///Users/name/generated.png")).toBe(false);
  expect(isBrowserRenderableImageSource("C:\\Users\\name\\generated.png")).toBe(false);
});
