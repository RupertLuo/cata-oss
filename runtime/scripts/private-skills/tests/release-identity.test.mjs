import assert from "node:assert/strict";
import test from "node:test";

import { nextSkillReleaseIdentity } from "../release-identity.mjs";

test("allocates the next same-day tag and strictly increasing release sequence", () => {
  const identity = nextSkillReleaseIdentity(
    [
      { tag: "skills-v2026.07.15.1", releaseSequence: 7 },
      { tag: "skills-v2026.07.15.3", releaseSequence: 8 },
      { tag: "skills-v2026.07.14.2", releaseSequence: 6 },
    ],
    "2026-07-15",
  );

  assert.deepEqual(identity, {
    tag: "skills-v2026.07.15.4",
    releaseSequence: 9,
  });
});

test("reserves draft tags while ignoring malformed tag names", () => {
  const identity = nextSkillReleaseIdentity(
    [
      { tag: "skills-v2026.07.16.1", releaseSequence: 11 },
      { tag: "skills-v2026.07.16.bad", releaseSequence: 99 },
      { tag: "runtime-v0.1.0-dev.13", releaseSequence: 100 },
      { tag: "skills-v2026.07.15.9", releaseSequence: 10 },
    ],
    "2026-07-16",
  );

  assert.deepEqual(identity, {
    tag: "skills-v2026.07.16.2",
    releaseSequence: 12,
  });
});

test("reserves an incomplete draft tag without treating its missing sequence as a valid release", () => {
  const identity = nextSkillReleaseIdentity(
    [
      { tag: "skills-v2026.07.16.1", releaseSequence: null },
      { tag: "skills-v2026.07.15.1", releaseSequence: 7 },
    ],
    "2026-07-16",
  );

  assert.deepEqual(identity, {
    tag: "skills-v2026.07.16.2",
    releaseSequence: 8,
  });
});

test("rejects malformed release metadata instead of silently reusing a sequence", () => {
  assert.throws(
    () => nextSkillReleaseIdentity([{ tag: "skills-v2026.07.16.1", releaseSequence: 0 }], "2026-07-16"),
    /positive integer/u,
  );
});
