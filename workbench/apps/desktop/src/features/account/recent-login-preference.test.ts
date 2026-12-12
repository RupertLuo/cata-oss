import { beforeEach, describe, expect, it } from "vitest";

import {
  forgetRecentLoginEmail,
  readRecentLoginEmails,
  RECENT_LOGIN_STORAGE_KEY,
  rememberRecentLoginEmail,
} from "./recent-login-preference";

beforeEach(() => localStorage.clear());

describe("recent login preference", () => {
  it("keeps the five most recently successful valid emails", () => {
    for (let index = 1; index <= 6; index += 1) {
      rememberRecentLoginEmail(`user${index}@example.com`);
    }
    rememberRecentLoginEmail(" User3@example.com ");

    expect(readRecentLoginEmails()).toEqual([
      "User3@example.com",
      "user6@example.com",
      "user5@example.com",
      "user4@example.com",
      "user2@example.com",
    ]);
  });

  it("forgets one email without exposing unknown or malformed records", () => {
    rememberRecentLoginEmail("one@example.com");
    rememberRecentLoginEmail("two@example.com");
    expect(forgetRecentLoginEmail("TWO@example.com")).toEqual(["one@example.com"]);

    localStorage.setItem(RECENT_LOGIN_STORAGE_KEY, JSON.stringify({ version: 2, emails: ["old@example.com"] }));
    expect(readRecentLoginEmails()).toEqual([]);
    localStorage.setItem(RECENT_LOGIN_STORAGE_KEY, "{");
    expect(readRecentLoginEmails()).toEqual([]);
  });

  it("rejects invalid emails and tolerates unavailable storage", () => {
    rememberRecentLoginEmail("not-an-email");
    rememberRecentLoginEmail(`${"x".repeat(250)}@example.com`);
    expect(readRecentLoginEmails()).toEqual([]);

    expect(readRecentLoginEmails({ getItem: () => { throw new Error("blocked"); } })).toEqual([]);
    expect(() => rememberRecentLoginEmail("ok@example.com", {
      getItem: () => null,
      setItem: () => { throw new Error("blocked"); },
    })).not.toThrow();
  });
});
