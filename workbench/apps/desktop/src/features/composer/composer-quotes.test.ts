// Boundary: shared Composer quoted-prompt presentation tests only.

import { describe, expect, it } from "vitest";

import { composePromptWithQuotes, parsePromptWithQuotes } from "./composer-quotes";

describe("quoted prompt presentation", () => {
  it("round-trips a quoted prompt", () => {
    const value = composePromptWithQuotes("这句话是什么意思？", ["第一行\n第二行"]);

    expect(parsePromptWithQuotes(value)).toEqual({
      prompt: "这句话是什么意思？",
      quotes: ["第一行\n第二行"],
    });
  });

  it("leaves ordinary prompts unchanged", () => {
    expect(parsePromptWithQuotes("继续解释")).toEqual({
      prompt: "继续解释",
      quotes: [],
    });
  });
});
