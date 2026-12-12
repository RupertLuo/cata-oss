import {
  act,
  cleanup,
  render,
  screen,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  useRef,
  type RefObject,
} from "react";

import { useLoadMoreSentinel } from "./useLoadMoreSentinel";

const onFailure = vi.fn();

let observerCallbacks: IntersectionObserverCallback[] = [];
let observerOptions: IntersectionObserverInit[] = [];
let observedTargets: Element[] = [];

class IntersectionObserverStub implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [0];
  disconnect = vi.fn();
  observe = vi.fn((target: Element) => observedTargets.push(target));
  takeRecords = vi.fn(() => []);
  unobserve = vi.fn();

  constructor(
    callback: IntersectionObserverCallback,
    options: IntersectionObserverInit = {},
  ) {
    observerCallbacks.push(callback);
    observerOptions.push(options);
  }
}

beforeEach(() => {
  observerCallbacks = [];
  observerOptions = [];
  observedTargets = [];
  vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
  onFailure.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useLoadMoreSentinel", () => {
  it("observes with the requested root and root margin", () => {
    render(
      <SentinelHarness
        enabled
        onLoadMore={vi.fn()}
        rootMargin="240px 0px"
      />,
    );

    expect(observerCallbacks).toHaveLength(1);
    expect(observerOptions[0]).toEqual({
      root: screen.getByTestId("load-more-root"),
      rootMargin: "240px 0px",
    });
    expect(observedTargets).toEqual([screen.getByTestId("load-more-sentinel")]);
  });

  it("allows only one in-flight request and retries after settlement", async () => {
    const first = deferred<void>();
    const onLoadMore = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockRejectedValueOnce(new Error("retryable"));
    render(<SentinelHarness enabled onLoadMore={onLoadMore} />);
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];

    act(() => {
      observerCallbacks[0](intersection, {} as IntersectionObserver);
      observerCallbacks[0](intersection, {} as IntersectionObserver);
    });
    expect(onLoadMore).toHaveBeenCalledOnce();

    await act(async () => first.resolve());
    await act(async () => {
      observerCallbacks[0](intersection, {} as IntersectionObserver);
    });
    expect(onLoadMore).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "retryable" }));
  });

  it("records a synchronous load failure with the caller's operation", () => {
    const failure = new Error("synchronous load failure");
    render(<SentinelHarness enabled onLoadMore={() => { throw failure; }} />);

    act(() => {
      observerCallbacks[0]([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver);
    });

    expect(onFailure).toHaveBeenCalledWith(failure);
  });

  it("does not observe while disabled and recovers when enabled", () => {
    const view = render(
      <SentinelHarness enabled={false} onLoadMore={vi.fn()} />,
    );
    expect(observerCallbacks).toHaveLength(0);

    view.rerender(<SentinelHarness enabled onLoadMore={vi.fn()} />);
    expect(observerCallbacks).toHaveLength(1);
  });

  it("degrades safely when IntersectionObserver is unavailable", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    expect(() => render(
      <SentinelHarness enabled onLoadMore={vi.fn()} />,
    )).not.toThrow();
    expect(screen.getByTestId("load-more-sentinel")).toBeVisible();
  });
});

function SentinelHarness({
  enabled,
  onLoadMore,
  rootMargin,
}: {
  enabled: boolean;
  onLoadMore(): Promise<unknown> | unknown;
  rootMargin?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useLoadMoreSentinel({
    enabled,
    onFailure,
    onLoadMore,
    rootMargin,
    rootRef: rootRef as RefObject<Element | null>,
  });
  return (
    <div data-testid="load-more-root" ref={rootRef}>
      <div data-testid="load-more-sentinel" ref={sentinelRef} />
    </div>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}
