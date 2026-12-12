// Boundary: shared Composer skill selection tests.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SkillPicker } from "./SkillPicker";

afterEach(cleanup);

// Published Skills only. This list used to name one that had been retired from the catalog, so it
// asserted a Chinese name for something no user could ever pick — and it kept passing because the
// display map still carried the dead entry. The release now fails when a published Skill has no
// name; nothing catches a name for a Skill that no longer exists, which is why the fixture has to
// be real.
const capabilities = [
  { id: "financial-model", version: "1.1.0", kind: "skill" as const },
  { id: "xlsx", version: "2.0.0", kind: "skill" as const },
  { id: "browser-automation", version: "1.0.2+release.7", kind: "skill" as const },
  { id: "company-research-report", version: "1.0.1+release.7", kind: "skill" as const },
];

describe("SkillPicker", () => {
  it("renders Chinese Skill names without release versions and orders selected Skills first", async () => {
    render(
      <SkillPicker
        capabilities={capabilities}
        lockedSkillIds={[]}
        onChange={vi.fn()}
        onOpenChange={vi.fn()}
        open
        selected={[{ id: "company-research-report", version: "1.0.1+release.7" }]}
      />,
    );

    expect(screen.getByRole("button", { name: "技能，已选 1 个" })).toBeVisible();
    const menu = screen.getByRole("region", { name: "本次使用的技能" });
    await waitFor(() => expect(menu).toBeVisible());
    const labels = within(menu).getAllByRole("checkbox").map((checkbox) => checkbox.parentElement?.textContent);
    expect(labels).toEqual(["公司研究报告", "财务模型", "电子表格", "浏览器自动化"]);
    expect(menu).not.toHaveTextContent("release");
    expect(menu).not.toHaveTextContent("1.0.");
  });

  it("filters Skills by Chinese display name or internal ID", async () => {
    render(
      <SkillPicker
        capabilities={capabilities}
        onChange={vi.fn()}
        onOpenChange={vi.fn()}
        open
        selected={[]}
      />,
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索技能" }), {
      target: { value: "浏览器" },
    });
    await waitFor(() => expect(screen.getByText("浏览器自动化")).toBeVisible());
    expect(screen.queryByText("表格审计")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索技能" }), {
      target: { value: "company-research" },
    });
    expect(screen.getByText("公司研究报告")).toBeVisible();
  });
});
