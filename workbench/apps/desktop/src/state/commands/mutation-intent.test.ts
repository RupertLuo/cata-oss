import { describe, expect, it } from "vitest";

import { opaqueMutationIntent } from "./mutation-intent";

describe("opaqueMutationIntent", () => {
  it("is stable for equivalent structured payloads", () => {
    const intents = [
      opaqueMutationIntent({ value: "secret", nested: { left: 1, right: 2 } }),
      opaqueMutationIntent({ nested: { right: 2, left: 1 }, value: "secret" }),
    ];

    expect(intents[0]).toBe(intents[1]);
  });

  it("changes without exposing the source payload", () => {
    const first = opaqueMutationIntent({ prompt: "private prompt one" });
    const second = opaqueMutationIntent({ prompt: "private prompt two" });

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[0-9a-f]{32}$/u);
    expect(first).not.toContain("private");
  });
});
