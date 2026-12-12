import { describe, expect, it } from "vitest";

import { emptyProjectFailureMessage } from "./ProjectNavigation";

describe("emptyProjectFailureMessage", () => {
  // The four causes electron/empty-project.mjs separates each point somewhere
  // different; one shared "check the name or the permissions" line sent a user
  // auditing folder permissions for a project they had already created once.
  it("names a duplicate folder rather than blaming the name or permissions", () => {
    expect(emptyProjectFailureMessage(new Error("empty_project_already_exists")))
      .toBe("下载文件夹里已经有同名文件夹，请换一个名称。");
  });

  it("distinguishes an illegal name from a permission refusal", () => {
    expect(emptyProjectFailureMessage(new Error("empty_project_invalid_name")))
      .toContain("不能包含");
    expect(emptyProjectFailureMessage(new Error("empty_project_filesystem_denied")))
      .toContain("权限");
  });

  it("falls back without inventing a cause", () => {
    expect(emptyProjectFailureMessage(new Error("empty_project_filesystem_failed")))
      .toBe("创建失败，请重试。");
    expect(emptyProjectFailureMessage("not an error")).toBe("创建失败，请重试。");
  });
});
