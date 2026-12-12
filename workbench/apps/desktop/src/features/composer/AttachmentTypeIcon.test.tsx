// Boundary: shared Composer attachment presentation tests.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { TurnAttachment } from "../../local-backend/contracts";
import { AttachmentTypeIcon } from "./AttachmentTypeIcon";

afterEach(cleanup);

describe("AttachmentTypeIcon", () => {
  it.each([
    ["brief.pdf", "file", undefined, "pdf"],
    ["report.docx", "file", undefined, "word"],
    ["source.zip", "file", undefined, "zip"],
    ["research", "file", "directory", "folder"],
  ] as const)("maps %s to the %s attachment icon", (name, kind, entryKind, icon) => {
    const attachment: TurnAttachment = {
      name,
      path: `/tmp/${name}`,
      kind,
      ...(entryKind ? { entryKind } : {}),
    };
    const { container } = render(<AttachmentTypeIcon attachment={attachment} />);

    expect(container.querySelector(".attachment-type-icon .file-type-icon"))
      .toHaveAttribute("data-file-icon", icon);
  });
});
