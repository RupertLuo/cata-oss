import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../crates/core-service/src/", import.meta.url);

test("thread loading state does not depend on Runtime orchestration or product protocols", async () => {
  const source = await readFile(
    new URL("runtime_adapter/thread_load_state.rs", root),
    "utf8",
  );
  const production = source.split("#[cfg(test)]")[0];
  assert.doesNotMatch(
    production,
    /\b(?:super|crate|catalyst_[a-z_]+)\s*::/u,
    "Keep cursor ownership and load generations independent; map errors in thread_history.",
  );
});

test("shared session invalidation stays independent from the backend composition", async () => {
  const source = await readFile(
    new URL("account_session_lifecycle.rs", root),
    "utf8",
  );
  const production = source.split("#[cfg(test)]")[0];
  assert.doesNotMatch(
    production,
    /\b(?:super|crate|catalyst_[a-z_]+)\s*::/u,
    "Account-aware services and composition must depend on the shared invalidation contract.",
  );
});
