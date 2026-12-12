import { fileURLToPath } from "node:url";

import { expect, test, type Locator, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

test.use({ channel: process.env.PLAYWRIGHT_CHANNEL });

let server: ViteDevServer;
let fixtureUrl: string;

test.beforeAll(async () => {
  server = await createServer({
    configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
    logLevel: "silent",
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
    },
  });
  await server.listen();
  const baseUrl = server.resolvedUrls?.local[0];
  if (!baseUrl) throw new Error("Vite did not expose a local fixture URL.");
  fixtureUrl = new URL("tests/layout/fixtures/conversation-timeline.html", baseUrl).href;
});

test.afterAll(async () => {
  await server?.close();
});

// Regression: production workspace + panel + virtualizer, synthetic history only.
// Proves browser geometry across width changes; native Electron surfaces are verified separately.
test("maximized auxiliary panel fills its workspace and restores docked width", async ({ page }) => {
  for (const width of [1180, 800]) {
    await page.setViewportSize({ width, height: 760 });
    await page.goto(fixtureUrl);
    await page.getByRole("button", { name: "切换辅助面板", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "辅助面板" });
    const docked = await panel.boundingBox();
    await page.getByRole("button", { name: "最大化面板" }).click();
    const workspace = page.locator(width < 980
      ? ".conversation-workspace-layout"
      : ".conversation-workspace-working-region");
    await expect.poll(async () => {
      const actual = await panel.boundingBox();
      const expected = await workspace.boundingBox();
      if (!actual || !expected) return Infinity;
      return Math.max(...(["x", "y", "width", "height"] as const)
        .map((key) => Math.abs(actual[key] - expected[key])));
    }).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await panel.boundingBox())?.width).toBe(docked?.width);
    await expect(page.getByRole("button", { name: "最大化面板" })).toBeVisible();
  }
});

test("long historical prompts stay disjoint when a side panel changes available width", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.goto(fixtureUrl);
  const viewport = page.getByTestId("conversation-viewport");
  const scrollToFirst = async () => {
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event("scroll"));
    });
    await expect(page.locator('[data-row-key="user:turn-0:user-0"]')).toBeVisible();
    await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
  };
  await scrollToFirst();
  for (const width of [1180, 980, 720, 1180]) {
    await viewport.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);
    await page.setViewportSize({ width, height: 760 });
    await page.getByRole("button", { name: "切换辅助面板", exact: true }).click();
    await scrollToFirst();
  }
});

test("historical rows remain disjoint after their hidden workspace changes width", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.goto(fixtureUrl);
  const viewport = page.getByTestId("conversation-viewport");
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll"));
  });
  const firstPrompt = page.locator('[data-row-key="user:turn-0:user-0"]');
  await expect(firstPrompt).toBeVisible();

  for (const width of [720, 1180, 980, 640]) {
    await page.getByRole("button", { name: "切换聊天可见性" }).click();
    await expect(viewport).toBeHidden();
    await page.setViewportSize({ width, height: 760 });
    await page.getByRole("button", { name: "切换辅助面板", exact: true }).click();
    await page.getByTestId("stream-latest").click();
    await page.getByTestId("append-turn").click();
    await page.getByRole("button", { name: "切换聊天可见性" }).click();
    await expect(firstPrompt).toBeVisible();
    await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
  }

  // A reader at the end still follows content received while away.
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);
  await page.getByRole("button", { name: "切换聊天可见性" }).click();
  await expect(viewport).toBeHidden();
  await page.getByTestId("append-turn").click();
  await page.getByRole("button", { name: "切换聊天可见性" }).click();
  await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);
  await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
});

test("a short conversation preserves its first message across hidden width changes", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.goto(`${fixtureUrl}?short`);
  const viewport = page.getByTestId("conversation-viewport");
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(0);
  await page.getByRole("button", { name: "切换聊天可见性" }).click();
  await expect(viewport).toBeHidden();
  await page.setViewportSize({ width: 720, height: 760 });
  await page.getByRole("button", { name: "切换聊天可见性" }).click();
  await expect(viewport).toBeVisible();
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(0);
  await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
});

test("streaming and appending keep virtual conversation rows disjoint", async ({ page }) => {
  await page.addInitScript(() => {
    const resizeObserverErrors: string[] = [];
    Object.assign(window, { __resizeObserverErrors: resizeObserverErrors });
    window.addEventListener("error", (event) => {
      if (event.message.includes("ResizeObserver loop")) {
        resizeObserverErrors.push(event.message);
      }
    });
  });
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.goto(fixtureUrl);

  const viewport = page.getByTestId("conversation-viewport");
  await expect(viewport).toBeVisible();
  expect(await viewport.evaluate((element) => getComputedStyle(element).overflowAnchor)).toBe("none");
  await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);
  await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
  expect(await page.locator(".conversation-timeline-row").count()).toBeLessThan(24);

  for (let index = 0; index < 5; index += 1) {
    await page.getByTestId("stream-latest").click();
    await expect(page.getByTestId("revision")).toHaveText(String(index + 1));
    await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
    await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);
  }

  await page.getByTestId("append-turn").click();
  await expect(page.getByTestId("revision")).toHaveText("6");
  await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
  await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);

  for (const width of [720, 1180, 640, 980]) {
    await page.setViewportSize({ width, height: 760 });
    await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
    await expect.poll(() => largestVisibleRowGap(page, viewport)).toBeLessThanOrEqual(80);
    await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeLessThanOrEqual(2);
  }
  expect(await page.evaluate(() => (
    (window as typeof window & { __resizeObserverErrors?: string[] }).__resizeObserverErrors ?? []
  ))).toEqual([]);

  await viewport.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 500);
    element.dispatchEvent(new Event("scroll"));
  });
  const readerOffset = await viewport.evaluate((element) => element.scrollTop);
  expect(await scrollDistanceFromBottom(viewport)).toBeGreaterThan(80);

  await page.getByTestId("stream-latest").click();
  await expect(page.getByTestId("revision")).toHaveText("7");
  await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
  await expect.poll(async () => Math.abs(
    await viewport.evaluate((element) => element.scrollTop) - readerOffset,
  )).toBeLessThanOrEqual(2);
});

async function scrollDistanceFromBottom(viewport: Locator) {
  return viewport.evaluate((element) => (
    element.scrollHeight - element.scrollTop - element.clientHeight
  ));
}

test("middle history stays readable after hidden resize and background messages", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 });
  await page.goto(fixtureUrl);
  const viewport = page.getByTestId("conversation-viewport");
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight / 2;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeGreaterThan(500);

  for (const width of [720, 1180, 640]) {
    await page.getByRole("button", { name: "切换聊天可见性" }).click();
    await expect(viewport).toBeHidden();
    await page.setViewportSize({ width, height: 760 });
    await page.getByTestId("stream-latest").click();
    await page.getByTestId("append-turn").click();
    await page.getByRole("button", { name: "切换聊天可见性" }).click();
    await expect(viewport).toBeVisible();
    // Assert actual mounted content as well as geometry, so an empty list cannot pass.
    await expect.poll(() => page.locator(".conversation-timeline-row").count()).toBeGreaterThan(2);
    await expect.poll(() => overlappingRowPairs(page)).toEqual([]);
    await expect.poll(() => largestVisibleRowGap(page, viewport)).toBeLessThanOrEqual(80);
    await expect.poll(() => scrollDistanceFromBottom(viewport)).toBeGreaterThan(500);
  }
});

async function overlappingRowPairs(page: Page) {
  return page.locator(".conversation-timeline-row").evaluateAll((elements) => {
    const rectangles = elements.map((element) => {
      const rectangle = element.getBoundingClientRect();
      return {
        bottom: rectangle.bottom,
        key: element.getAttribute("data-row-key") ?? "unknown",
        top: rectangle.top,
      };
    });
    return rectangles.slice(1).flatMap((rectangle, index) => {
      const previous = rectangles[index];
      return rectangle.top < previous.bottom - 0.5
        ? [`${previous.key} overlaps ${rectangle.key}`]
        : [];
    });
  });
}

async function largestVisibleRowGap(page: Page, viewport: Locator) {
  const viewportBox = await viewport.boundingBox();
  if (!viewportBox) return Number.POSITIVE_INFINITY;
  return page.locator(".conversation-timeline-row").evaluateAll((elements, box) => {
    const top = box.y;
    const bottom = box.y + box.height;
    const rectangles = elements
      .map((element) => element.getBoundingClientRect())
      .filter((rectangle) => rectangle.bottom > top && rectangle.top < bottom)
      .sort((left, right) => left.top - right.top);
    let cursor = top;
    let largestGap = 0;
    for (const rectangle of rectangles) {
      largestGap = Math.max(largestGap, rectangle.top - cursor);
      cursor = Math.max(cursor, rectangle.bottom);
    }
    return Math.max(largestGap, bottom - cursor);
  }, viewportBox);
}
