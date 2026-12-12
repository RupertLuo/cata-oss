import { describe, expect, it } from "vitest";

import type {
  ArtifactResource,
  ItemResource,
  ThreadResource,
  TurnResource,
} from "../../local-backend/contracts";
import {
  artifactCatalogRefreshKey,
  artifactsForThread,
  deliverableGroupsForThread,
  deliverablesForTurn,
  previewKind,
} from "./artifact-model";

const artifact = (id: string, threadId: string, turnId: string, createdAt: number, mimeType: string): ArtifactResource => ({
  id, digest: id.padEnd(64, "a"), name: `${id}.txt`, size: 12, mimeType, createdAt,
  sourceRelativePath: `${id}.txt`, captureKind: "autoCreated", completionStatus: "complete",
  finalizedAt: createdAt,
  materializedPath: `/app-data/artifacts/${threadId}/${turnId}/${id}.txt`,
  provenance: {
    threadId, turnId, quickstartId: null, configVersion: null,
    skillReleases: [], },
});

describe("artifact model", () => {
  it("filters to the thread's own captures, newest first", () => {
    const artifacts = [
      artifact("old", "thread-1", "turn-a", 1, "text/plain"),
      artifact("other", "thread-2", "turn-a", 9, "text/plain"),
      artifact("new", "thread-1", "turn-b", 3, "image/png"),
      artifact("middle", "thread-1", "turn-a", 2, "application/pdf"),
    ];
    expect(artifactsForThread(artifacts, "thread-1").map((item) => item.id))
      .toEqual(["new", "middle", "old"]);
  });

  it("classifies only safe built-in previews", () => {
    expect(previewKind("text/markdown")).toBe("text");
    expect(previewKind("image/png")).toBe("image");
    expect(previewKind("application/pdf")).toBe("pdf");
    expect(previewKind("application/vnd.openxmlformats-officedocument.wordprocessingml.document"))
      .toBe("unsupported");
  });
});

describe("artifact catalog refresh key", () => {
  it("uses the same empty key when the thread is absent or has no turns", () => {
    expect(artifactCatalogRefreshKey(undefined)).toBe("");
    expect(artifactCatalogRefreshKey(threadOf())).toBe("");
  });

  it("ignores conversational item text and state changes", () => {
    const before = threadOf({
      id: "turn-a",
      state: "inProgress",
      items: [
        { id: "user", kind: "userMessage", state: "streaming", text: "first" },
        { id: "agent", kind: "agentMessage", state: "streaming", text: "draft" },
        { id: "reasoning", kind: "reasoning", state: "streaming", text: "thinking" },
      ],
    });
    const after = threadOf({
      ...before.turns[0],
      items: [
        { id: "user", kind: "userMessage", state: "completed", text: "second" },
        { id: "agent", kind: "agentMessage", state: "completed", text: "answer" },
        { id: "reasoning", kind: "reasoning", state: "completed", text: "done" },
      ],
    });

    expect(artifactCatalogRefreshKey(after)).toBe(artifactCatalogRefreshKey(before));
  });

  type RefreshKeyChange = {
    turnState?: TurnResource["state"];
    id?: string;
    kind?: ItemResource["kind"];
    itemState?: ItemResource["state"];
    activityStatus?: string;
    resultAvailable?: boolean;
    savedPath?: string;
  };
  const refreshKeyChanges: Array<[string, RefreshKeyChange]> = [
    ["turn state", { turnState: "completed" as const }],
    ["material item id", { id: "tool-b" }],
    ["material item kind", { kind: "imageGeneration" as const }],
    ["material item state", { itemState: "completed" as const }],
    ["material activity status", { activityStatus: "completed" }],
    ["material result availability", { resultAvailable: true }],
    ["material saved path", { savedPath: "D:/work/report.docx" }],
  ];

  it.each(refreshKeyChanges)("changes when %s changes", (_label, change) => {
    const material = {
      id: "tool-a",
      kind: "dynamicToolCall" as const,
      state: "streaming" as const,
    };
    const before = threadOf({
      id: "turn-a",
      state: "inProgress",
      items: [material],
    });
    const after = threadOf({
      id: "turn-a",
      state: change.turnState ?? "inProgress",
      items: [{
        ...material,
        id: change.id ?? material.id,
        kind: change.kind ?? material.kind,
        state: change.itemState ?? material.state,
        activityStatus: change.activityStatus,
        resultAvailable: change.resultAvailable,
        savedPath: change.savedPath,
      }],
    });

    expect(artifactCatalogRefreshKey(after)).not.toBe(artifactCatalogRefreshKey(before));
  });
});

const named = (name: string, relative = name, turnId = "turn-a"): ArtifactResource => ({
  id: `${turnId}:${name}`, digest: name.padEnd(64, "a"), name, size: 12,
  mimeType: "application/octet-stream",
  createdAt: 1, sourceRelativePath: relative, captureKind: "autoCreated",
  completionStatus: "complete", finalizedAt: 1,
  materializedPath: `/app-data/artifacts/${name}`,
  provenance: {
    threadId: "thread-1", turnId, quickstartId: null, configVersion: null,
    skillReleases: [],
  },
});

const turn = (id: string, ...texts: string[]) => ({
  id,
  state: "completed" as const,
  items: texts.map((text, index) => ({
    id: `${id}-m${index}`, kind: "agentMessage" as const, state: "completed" as const, text,
  })),
});

const threadOf = (...turns: TurnResource[]): ThreadResource => ({
  id: "thread-1", name: null, preview: "", ephemeral: false, modelProvider: "catalyst",
  cwd: "D:/work", turns,
});

describe("deliverables the assistant linked", () => {
  it("takes local file links from assistant messages and leaves web links alone", () => {
    const deliverables = deliverablesForTurn(turn(
      "turn-a",
      "报告在 [光模块研究.docx](D:/work/out/光模块研究.docx)，来源见 [链接](https://example.com/a)。",
    ));
    expect(deliverables.map((item) => item.path)).toEqual(["D:/work/out/光模块研究.docx"]);
    expect(deliverables[0].name).toBe("光模块研究.docx");
  });

  it("ignores a capture the reply never linked, whatever its type", () => {
    // base_instructions tells the model to link finished files and leave scratch output unlinked,
    // so an uncited docx is working material — no shape heuristic gets a vote.
    const deliverables = deliverablesForTurn(
      turn("turn-a", "[报告.docx](D:/work/out/报告.docx)"),
      [named("报告.docx", "out/报告.docx"), named("草稿.docx", "out/草稿.docx")],
    );
    expect(deliverables.map((item) => item.name)).toEqual(["报告.docx"]);
    expect(deliverables[0].artifact?.name).toBe("报告.docx");
  });

  it("keeps a linked file without a frozen artifact", () => {
    // The link stands on its own and carries the absolute path.
    const deliverables = deliverablesForTurn(
      turn("turn-a", "改好了：[既有说明.md](D:/work/既有说明.md)"),
      [],
    );
    expect(deliverables).toHaveLength(1);
    expect(deliverables[0].artifact).toBeUndefined();
    expect(deliverables[0].path).toBe("D:/work/既有说明.md");
  });

  it("does not count a link the assistant only showed inside a code block", () => {
    const deliverables = deliverablesForTurn(turn(
      "turn-a",
      "写法如下：\n\n```md\n[示例.docx](D:/work/示例.docx)\n```\n\n实际产出：[真实.docx](D:/work/真实.docx)",
    ));
    expect(deliverables.map((item) => item.name)).toEqual(["真实.docx"]);
  });

  it("groups by turn newest first and keeps a re-linked file only under its latest turn", () => {
    const groups = deliverableGroupsForThread(
      threadOf(
        turn("turn-a", "初稿 [报告.docx](D:/work/报告.docx) 和 [附录.md](D:/work/附录.md)"),
        turn("turn-b", "已更新 [报告.docx](D:/work/报告.docx)"),
      ),
      [named("报告.docx", "报告.docx", "turn-b")],
    );
    expect(groups.map((group) => [group.turnNumber, group.deliverables.map((item) => item.name)]))
      .toEqual([[2, ["报告.docx"]], [1, ["附录.md"]]]);
    // The freshest capture backs the surviving row.
    expect(groups[0].deliverables[0].artifact?.provenance.turnId).toBe("turn-b");
  });

  it("dedupes a path the same reply linked twice", () => {
    const deliverables = deliverablesForTurn(turn(
      "turn-a",
      "见 [报告.docx](D:/work/报告.docx)。再说一次：[报告](D:/work/报告.docx)",
    ));
    expect(deliverables).toHaveLength(1);
  });

  it("discovers the raw-spaced Chinese file URL from final content once", () => {
    const path = "C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx";
    const deliverables = deliverablesForTurn(turn(
      "turn-a",
      [
        "已完成：[ST 京蓝公司研究报告.docx](file:///C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx)",
        "重复链接：[报告](file:///C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx)",
      ].join("\n\n"),
    ));

    expect(deliverables).toEqual([expect.objectContaining({
      name: "ST 京蓝公司研究报告.docx",
      path,
      turnId: "turn-a",
    })]);
  });

  it("does not discover prose, directory, HTTP, or code examples as deliverables", () => {
    const deliverables = deliverablesForTurn(turn(
      "turn-a",
      [
        "不存在的纯文本 file:///C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx",
        "[目录](file:///C:/Users/DELL/Downloads/京蓝/我的 文件夹)",
        "[网页](https://example.com/ST 京蓝公司研究报告.docx)",
        "`[代码示例](file:///C:/Users/DELL/Downloads/京蓝/ST 京蓝公司研究报告.docx)`",
      ].join("\n\n"),
    ));

    expect(deliverables).toEqual([]);
  });
});
