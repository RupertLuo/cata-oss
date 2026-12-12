import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  EvidenceCard,
  parseEvidenceReference,
  type EvidenceReference,
} from "./EvidenceCard";
import type { EvidenceReviewStatus } from "./evidence-review";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const evidence: EvidenceReference = {
  version: 1,
  title: "Annual report",
  quote: "Revenue 100",
  source: {
    type: "artifact",
    path: "report.pdf",
    digest: "a".repeat(64),
    page: 2,
  },
};
it("rejects invalid source identities and executable web URLs", () => {
  expect(parseEvidenceReference(JSON.stringify(evidence))).toEqual(evidence);
  for (const source of [
    { type: "web", url: "javascript:alert(1)" },
    { ...evidence.source, path: "../other.pdf" },
    { ...evidence.source, page: 0 },
    { ...evidence.source, table: { row: 2 } },
    {
      type: "artifact",
      path: "source.csv",
      digest: "a".repeat(64),
      table: { row: 0 },
    },
  ]) {
    expect(
      parseEvidenceReference(JSON.stringify({ ...evidence, source })),
    ).toBeNull();
  }
});
it("carries the verified artifact identity and original table coordinates into the read-only preview", async () => {
  const tableEvidence: EvidenceReference = {
    ...evidence,
    quote: "20",
    source: {
      type: "artifact",
      path: "source.xlsx",
      digest: "a".repeat(64),
      table: { sheet: "Data", row: 6, column: 5 },
    },
  };
  expect(parseEvidenceReference(JSON.stringify(tableEvidence))).toEqual(
    tableEvidence,
  );
  const resolve = vi.fn(async () => ({
    path: "/snapshot.xlsx",
    digest: "a".repeat(64),
  }));
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  const open = vi.fn();
  render(
    <EvidenceCard
      evidence={tableEvidence}
      threadId="owned"
      ready
      onOpenFilePath={open}
    />,
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "查看原文" })),
  );
  expect(resolve).toHaveBeenCalledWith("owned", {
    version: 1,
    path: "source.xlsx",
    digest: "a".repeat(64),
  });
  const anchor = JSON.parse(
    decodeURIComponent(open.mock.calls[0][0].split("#cata-evidence=")[1]),
  );
  // The contract is the verified identity plus the original coordinates, not a closed shape:
  // `sourcePath` is load-bearing downstream, where it keys preview tab reuse per original source.
  expect(anchor).toMatchObject({
    title: "Annual report",
    quote: "20",
    digest: "a".repeat(64),
    table: { sheet: "Data", row: 6, column: 5 },
    sourcePath: "source.xlsx",
  });
});
it("does not open a stale source after switching tasks", async () => {
  let finish!: (value: unknown) => void;
  const resolve = vi.fn(
    () =>
      new Promise((done) => {
        finish = done;
      }),
  );
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  const open = vi.fn();
  const view = render(
    <EvidenceCard
      evidence={evidence}
      threadId="first"
      ready
      onOpenFilePath={open}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "查看原文" }));
  view.rerender(
    <EvidenceCard
      evidence={evidence}
      threadId="second"
      ready
      onOpenFilePath={open}
    />,
  );
  await act(async () =>
    finish({ path: "/snapshot.pdf", digest: "a".repeat(64) }),
  );
  expect(open).not.toHaveBeenCalled();
});

function reviewStatus(reviewed = false): EvidenceReviewStatus {
  return {
    artifactId: "snapshot",
    digest: "a".repeat(64),
    review: {
      artifactId: "snapshot",
      digest: "a".repeat(64),
      revision: reviewed ? 1 : 0,
      reviewed,
      updatedAt: reviewed ? 100 : null,
    },
    hasNewerVersion: false,
    hasOtherVersions: false,
  };
}

it("shows only saved human reviews, never model claims, and restores after remount", async () => {
  let saved = reviewStatus();
  const status = vi.fn(async () => saved);
  const setReviewed = vi.fn(async () => {
    saved = reviewStatus(true);
    return saved;
  });
  vi.stubGlobal("catalystDesktop", {
    evidence: { status, setReviewed, resolve: vi.fn() },
  });
  const claimed = { ...evidence, reviewed: true, hasNewerVersion: true };
  const first = render(
    <EvidenceCard evidence={claimed} threadId="owned" ready />,
  );
  expect(
    await screen.findByRole("button", { name: "标记人工已核对" }),
  ).toBeInTheDocument();
  expect(setReviewed).not.toHaveBeenCalled();
  expect(screen.queryByText(/来源已有较新版本/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "标记人工已核对" }));
  expect(
    await screen.findByRole("button", { name: "撤销人工核对" }),
  ).toBeInTheDocument();
  first.unmount();
  render(<EvidenceCard evidence={evidence} threadId="owned" ready />);
  expect(
    await screen.findByRole("button", { name: "撤销人工核对" }),
  ).toBeInTheDocument();
  expect(setReviewed).toHaveBeenCalledTimes(1);
});

it("retries a lost review reply with the same request ID and revision", async () => {
  const setReviewed = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost reply"))
    .mockResolvedValueOnce(reviewStatus(true));
  vi.stubGlobal("catalystDesktop", {
    evidence: {
      status: vi.fn(async () => reviewStatus()),
      setReviewed,
      resolve: vi.fn(),
    },
  });
  render(<EvidenceCard evidence={evidence} threadId="owned" ready />);
  fireEvent.click(
    await screen.findByRole("button", { name: "标记人工已核对" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "重试保存" }));
  expect(
    await screen.findByRole("button", { name: "撤销人工核对" }),
  ).toBeInTheDocument();
  expect(setReviewed.mock.calls[0][2]).toEqual(setReviewed.mock.calls[1][2]);
});

it("ignores a previous task's delayed review status", async () => {
  let finish!: (value: EvidenceReviewStatus) => void;
  const status = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(reviewStatus());
  vi.stubGlobal("catalystDesktop", {
    evidence: { status, setReviewed: vi.fn(), resolve: vi.fn() },
  });
  const view = render(
    <EvidenceCard evidence={evidence} threadId="first" ready />,
  );
  view.rerender(<EvidenceCard evidence={evidence} threadId="second" ready />);
  await act(async () => finish(reviewStatus(true)));
  expect(
    await screen.findByRole("button", { name: "标记人工已核对" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "撤销人工核对" }),
  ).not.toBeInTheDocument();
});

it("shows a trusted newer-source hint while opening the cited old snapshot", async () => {
  const status = vi.fn(async () => ({
    ...reviewStatus(),
    hasNewerVersion: true,
    hasOtherVersions: true,
  }));
  const resolve = vi.fn(async () => ({
    path: "/original/report.pdf",
    digest: "a".repeat(64),
  }));
  const open = vi.fn();
  vi.stubGlobal("catalystDesktop", {
    evidence: { status, setReviewed: vi.fn(), resolve },
  });
  render(
    <EvidenceCard
      evidence={evidence}
      threadId="owned"
      ready
      onOpenFilePath={open}
    />,
  );
  expect(await screen.findByText(/来源已有较新版本/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "查看原文" }));
  await waitFor(() => expect(open).toHaveBeenCalled());
  expect(open.mock.calls[0][0]).toMatch(
    /^\/original\/report.pdf#cata-evidence=/,
  );
  expect(resolve).toHaveBeenCalledWith("owned", {
    version: 1,
    path: "report.pdf",
    digest: "a".repeat(64),
  });
});
