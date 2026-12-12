import { describe, expect, it } from "vitest";
import { presentEvidenceMarkdown } from "./evidence-markdown";

const reference = {
  version: 1,
  title: "SLA",
  source: {
    type: "artifact",
    path: "tickets.csv",
    digest: "a".repeat(64),
    table: { row: 2, column: 5 },
  },
};
const href = `cata-evidence:${encodeURIComponent(JSON.stringify(reference))}`;

describe("evidence Markdown presentation", () => {
  it("preserves valid source identity and surrounding table Markdown exactly", () => {
    const text = `| SLA | [91.7%](<${href}>) |\n\n后续说明。`;
    expect(presentEvidenceMarkdown(text, false)).toBe(text);
  });
  it.each([
    "[91.7%](<cata-evidence:%broken>)",
    '[91.7%](cata-evidence:{"version":1,"source":{"path":"x"}})',
    "[91.7%](<cata-evidence:%7B%22version%22%3A1",
    "cata-evidence:%7B%22source%22%3A%22bad%22%7D",
    "[91.7%](<CATA-EVIDENCE:%broken>)",
    "[91.7%](<cata-evidence:%7B%22source%22\n  %3A%22bad%22%7D>)",
    `[91.7%](<cata-evidence:${"%22".repeat(10000)}>)`,
  ])(
    "contains malformed payloads without deleting following prose %#",
    (broken) => {
      const shown = presentEvidenceMarkdown(
        `${broken}\n\n这是后续结论。`,
        false,
      );
      expect(shown).not.toContain("%22");
      expect(shown).not.toContain("%broken");
      expect(shown).not.toContain('"source"');
      expect(shown).toContain("cata-evidence-unavailable:invalid");
      expect(shown).toContain("这是后续结论。");
    },
  );
  it("does not make partial streamed citations clickable, then accepts the completed reference", () => {
    expect(
      presentEvidenceMarkdown(`[91.7%](<${href.slice(0, -5)}`, true),
    ).toContain("cata-evidence-unavailable:pending");
    expect(presentEvidenceMarkdown(`[91.7%](<${href}>)`, false)).toBe(
      `[91.7%](<${href}>)`,
    );
  });
  it("preserves fenced code and ordinary web and file links", () => {
    const code =
      '```ts\nconst schema = "cata-evidence:%broken";\n```\n[网页](https://example.com?q=cata-evidence:test) [文件](data.csv)';
    expect(presentEvidenceMarkdown(code, false)).toBe(code);
  });
  it("contains a broken reference after a code block and keeps nearby valid links", () => {
    const text = `~~~text\ncode\n~~~\n[bad](cata-evidence:%broken) [good](<${href}>)`;
    expect(presentEvidenceMarkdown(text, false)).toContain(`[good](<${href}>)`);
    expect(presentEvidenceMarkdown(text, false)).not.toContain("%broken");
  });
});
