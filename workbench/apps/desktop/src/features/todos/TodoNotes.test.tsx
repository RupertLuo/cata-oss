import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { TodoNotes } from "./TodoNotes";

afterEach(cleanup);

it("projects existing feed notes into collapsed source links while retaining user prose", () => {
  const { container } = render(<TodoNotes notes={'会前阅读\nING THINK：https://think.ing.com/articles/cpi\n财联社：https://www.cls.cn/detail/123'} />);
  expect(screen.getByText("会前阅读")).toBeVisible();
  expect(screen.getByText("关联报道 · 2 篇")).toBeVisible();
  const details = container.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(container.textContent).not.toContain("https://");
  details.open = true;
  expect(screen.getByRole("link", { name: "ING THINK think.ing.com" })).toHaveAttribute("href", "https://think.ing.com/articles/cpi");
  expect(screen.getAllByRole("link")).toHaveLength(2);
});

it("keeps ordinary notes and unsafe or invalid references as text", () => {
  const notes = '备注：请保留原文\n来源：javascript:alert(1)\n来源：https://\n来源：https://user:pass@example.com';
  const { container } = render(<TodoNotes notes={notes} />);
  expect(container.textContent).toBe(notes);
  expect(container.querySelector("a")).toBeNull();
  expect(container.querySelector("details")).toBeNull();
});
