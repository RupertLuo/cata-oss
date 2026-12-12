import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FileTypeIcon, fileIconName } from "./FileTypeIcon";

describe("FileTypeIcon", () => {
  it("maps common documents, archives, code and application files", () => {
    expect(fileIconName("report.pdf", "file", false)).toBe("pdf");
    expect(fileIconName("research.docx", "file", false)).toBe("word");
    expect(fileIconName("model.xlsx", "file", false)).toBe("table");
    expect(fileIconName("deck.pptx", "file", false)).toBe("powerpoint");
    expect(fileIconName("photo.jpeg", "file", false)).toBe("image");
    expect(fileIconName("source.zip", "file", false)).toBe("zip");
    expect(fileIconName("installer.dmg", "file", false)).toBe("disc");
    expect(fileIconName("mobile.apk", "file", false)).toBe("android");
    expect(fileIconName("component.tsx", "file", false)).toBe("typescript");
    expect(fileIconName("unknown.bin", "file", false)).toBe("file");
  });

  it("distinguishes open and closed folders and renders the selected SVG", () => {
    expect(fileIconName("docs", "directory", false)).toBe("folder");
    expect(fileIconName("docs", "directory", true)).toBe("folder-open");

    const { container, rerender } = render(
      <FileTypeIcon expanded={false} kind="file" name="report.pdf" />,
    );
    expect(container.querySelector("img")).toHaveAttribute("data-file-icon", "pdf");

    rerender(<FileTypeIcon expanded kind="directory" name="docs" />);
    expect(container.querySelector("img")).toHaveAttribute("data-file-icon", "folder-open");
  });
});
