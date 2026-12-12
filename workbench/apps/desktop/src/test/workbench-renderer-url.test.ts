import { describe, expect, it } from "vitest";

import { workbenchRendererKind } from "./workbench-renderer-url";

describe("workbenchRendererKind", () => {
  it("recognizes the exact development renderer URL", () => {
    expect(workbenchRendererKind("http://127.0.0.1:1420/")).toBe("dev");
    expect(workbenchRendererKind("http://127.0.0.1:1420/index.html")).toBeNull();
    expect(workbenchRendererKind("http://localhost:1420/")).toBeNull();
  });

  it("recognizes the packaged renderer paths emitted on macOS and Windows", () => {
    expect(workbenchRendererKind(
      "file:///Applications/Cata%20Preview.app/Contents/Resources/app.asar/dist/index.html",
    )).toBe("packaged");
    expect(workbenchRendererKind(
      "file:///C:/Program%20Files/Cata/resources/app.asar/dist/index.html",
    )).toBe("packaged");
  });

  it("rejects similar paths, non-file URLs, and QCC pages", () => {
    expect(workbenchRendererKind(
      "file:///Applications/Cata.app/Contents/Resource/app.asar/dist/index.html",
    )).toBeNull();
    expect(workbenchRendererKind(
      "file:///C:/Cata/resources/app.asar/dist/index.html.backup",
    )).toBeNull();
    expect(workbenchRendererKind(
      "https://example.com/Resources/app.asar/dist/index.html",
    )).toBeNull();
    expect(workbenchRendererKind("https://www.qcc.com/web/search?key=Cata")).toBeNull();
  });
});
