import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MainChatCodeBlock } from "./MainChatCodeBlock";

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn((_options: { theme: string }) => {}),
  render: vi.fn(async (_id: string, _code: string) => ({ svg: "<svg aria-label=\"diagram\"></svg>" })),
}));
const shiki = vi.hoisted(() => ({
  codeToHtml: vi.fn(async (_code: string, _options: unknown) => (
    "<pre class=\"shiki\">highlighted</pre>"
  )),
}));

vi.mock("mermaid", () => ({ default: mermaid }));
vi.mock("shiki", () => shiki);

describe("MainChatCodeBlock", () => {
  it.each(["cata-visualization", "cata-evidence"])("does not expose empty or malformed %s as a code panel", async (language) => {
    const view = render(<MainChatCodeBlock ready threadId="owned-thread"><code className={`language-${language}`}>{" "}</code></MainChatCodeBlock>);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<MainChatCodeBlock ready threadId="owned-thread"><code className={`language-${language}`}>{"{invalid payload"}</code></MainChatCodeBlock>);
    expect(screen.getByRole("status")).toHaveTextContent("暂时无法显示");
    expect(view.container.textContent).not.toContain("invalid payload");
    expect(view.container.querySelector("pre")).toBeNull();
    expect(shiki.codeToHtml).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    mermaid.render.mockImplementation(async (_id, _code) => ({
      svg: "<svg aria-label=\"diagram\"></svg>",
    }));
    shiki.codeToHtml.mockImplementation(async (_code, _options) => (
      "<pre class=\"shiki\">highlighted</pre>"
    ));
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("renders Mermaid with its dark theme under catalyst-dark", async () => {
    document.documentElement.dataset.theme = "catalyst-dark";

    render(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; A--&gt;B</code>
      </MainChatCodeBlock>,
    );

    await waitFor(() => {
      expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({
        theme: "dark",
      }));
    });
    await screen.findByLabelText("diagram");
  });

  it("serializes Mermaid initialize and render across themes", async () => {
    const firstRender = deferred<{ svg: string }>();
    mermaid.render
      .mockImplementationOnce(() => firstRender.promise)
      .mockResolvedValueOnce({ svg: "<svg aria-label=\"light diagram\"></svg>" });
    document.documentElement.dataset.theme = "catalyst-dark";

    const darkBlock = render(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; dark</code>
      </MainChatCodeBlock>,
    );
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));

    document.documentElement.dataset.theme = "catalyst-light";
    const lightBlock = render(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; light</code>
      </MainChatCodeBlock>,
    );

    expect(mermaid.initialize).toHaveBeenCalledTimes(1);
    firstRender.resolve({ svg: "<svg aria-label=\"dark diagram\"></svg>" });
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    await screen.findByLabelText("light diagram");

    const themes = mermaid.initialize.mock.calls.map(([options]) => options.theme);
    expect(themes[0]).toBe("dark");
    expect(themes.slice(1).every((theme) => theme === "default")).toBe(true);
    darkBlock.unmount();
    lightBlock.unmount();
  });

  it("does not commit an old Mermaid result after the source changes", async () => {
    const oldRender = deferred<{ svg: string }>();
    const newRender = deferred<{ svg: string }>();
    mermaid.render
      .mockImplementationOnce(() => oldRender.promise)
      .mockImplementationOnce(() => newRender.promise);

    const view = render(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; old</code>
      </MainChatCodeBlock>,
    );
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));

    view.rerender(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; new</code>
      </MainChatCodeBlock>,
    );
    await act(async () => {
      oldRender.resolve({ svg: "<svg aria-label=\"old diagram\"></svg>" });
      await oldRender.promise;
    });

    expect(screen.queryByLabelText("old diagram")).toBeNull();
    newRender.resolve({ svg: "<svg aria-label=\"new diagram\"></svg>" });
    await screen.findByLabelText("new diagram");
  });

  it("discards a Mermaid result completed after unmount", async () => {
    const pendingRender = deferred<{ svg: string }>();
    mermaid.render.mockImplementationOnce(() => pendingRender.promise);
    const view = render(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; unmounted</code>
      </MainChatCodeBlock>,
    );
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));

    view.unmount();
    pendingRender.resolve({ svg: "<svg aria-label=\"unmounted diagram\"></svg>" });
    await pendingRender.promise;

    expect(screen.queryByLabelText("unmounted diagram")).toBeNull();
  });

  it("schedules Shiki highlighting with the original source", async () => {
    render(
      <MainChatCodeBlock>
        <code className="language-typescript">const answer = 42;</code>
      </MainChatCodeBlock>,
    );

    await waitFor(() => {
      expect(shiki.codeToHtml).toHaveBeenCalledWith(
        "const answer = 42;",
        expect.objectContaining({ lang: "typescript" }),
      );
    });
    expect(await screen.findByText("highlighted")).toBeTruthy();
  });

  it("starts the Mermaid timeout budget only when a queued render begins", async () => {
    vi.useFakeTimers();
    const firstRender = deferred<{ svg: string }>();
    const queuedRender = deferred<{ svg: string }>();
    mermaid.render
      .mockImplementationOnce(() => firstRender.promise)
      .mockImplementationOnce(() => queuedRender.promise);

    render(
      <>
        <MainChatCodeBlock>
          <code className="language-mermaid">graph TD; first budget</code>
        </MainChatCodeBlock>
        <MainChatCodeBlock>
          <code className="language-mermaid">graph TD; queued budget</code>
        </MainChatCodeBlock>
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mermaid.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(14_000);
      firstRender.resolve({ svg: "<svg aria-label=\"first budget diagram\"></svg>" });
      await firstRender.promise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mermaid.render).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(1_001);
      await Promise.resolve();
    });
    expect(screen.getByRole("status")).toHaveTextContent("正在渲染图表");
    expect(screen.queryByText("graph TD; queued budget")).toBeNull();

    await act(async () => {
      queuedRender.resolve({ svg: "<svg aria-label=\"queued budget diagram\"></svg>" });
      await queuedRender.promise;
    });
    expect(screen.getByLabelText("queued budget diagram")).toBeVisible();
  });

  it("opens an app-lifetime fallback circuit when a running Mermaid render never settles", async () => {
    vi.useFakeTimers();
    const stuckRender = deferred<{ svg: string }>();
    mermaid.render.mockImplementationOnce(() => stuckRender.promise);

    render(
      <>
        <MainChatCodeBlock>
          <code className="language-mermaid">graph TD; stuck</code>
        </MainChatCodeBlock>
        <MainChatCodeBlock>
          <code className="language-mermaid">graph TD; queued</code>
        </MainChatCodeBlock>
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mermaid.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(screen.getByText("graph TD; stuck")).toBeVisible();
    expect(screen.getByText("graph TD; queued")).toBeVisible();

    render(
      <MainChatCodeBlock>
        <code className="language-mermaid">graph TD; after</code>
      </MainChatCodeBlock>,
    );
    expect(screen.getByText("graph TD; after")).toBeVisible();
    expect(mermaid.render).toHaveBeenCalledTimes(1);

    await act(async () => {
      stuckRender.resolve({ svg: "<svg aria-label=\"late diagram\"></svg>" });
      await stuckRender.promise;
    });
    expect(screen.queryByLabelText("late diagram")).toBeNull();
  });

});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
