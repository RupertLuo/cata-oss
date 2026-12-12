import assert from "node:assert/strict";
import test from "node:test";

import { createDesktopResourceStack } from "./desktop-resource-stack.mjs";

test("rolls back acquired resources once in reverse order", async () => {
  const released = [];
  const stack = createDesktopResourceStack({ generation: 7 });
  stack.register("first", async (reason) => released.push(["first", reason]));
  stack.register("second", async (reason) => released.push(["second", reason]));

  const first = stack.shutdown("startup-failure");
  const second = stack.shutdown("ordinary-quit");

  assert.equal(first, second);
  await Promise.all([first, second]);
  assert.deepEqual(released, [
    ["second", "startup-failure"],
    ["first", "startup-failure"],
  ]);
  assert.equal(stack.phase(), "closed");
});

test("continues reverse cleanup and retries only failed owners", async () => {
  const released = [];
  const failures = [];
  let fail = true;
  const stack = createDesktopResourceStack({
    generation: 1,
    onReleaseError: (name, error) => failures.push([name, error.message]),
  });
  stack.register("first", () => released.push("first"));
  stack.register("failing", () => {
    released.push("failing");
    if (fail) throw new Error("injected");
  });
  stack.register("last", () => released.push("last"));

  await assert.rejects(stack.shutdown(), /cleanup was incomplete/u);

  assert.deepEqual(released, ["last", "failing", "first"]);
  assert.deepEqual(failures, [["failing", "injected"]]);
  assert.equal(stack.phase(), "closing");

  fail = false;
  await stack.shutdown("retry");
  assert.deepEqual(released, ["last", "failing", "first", "failing"]);
  assert.equal(stack.phase(), "closed");
});

test("keeps the resource rejection authoritative when release reporting also fails", async () => {
  const releaseFailure = new Error("release failed");
  const stack = createDesktopResourceStack({
    generation: 1,
    onReleaseError: () => { throw new Error("reporting failed"); },
  });
  const resource = stack.register("failing", () => { throw releaseFailure; });

  await assert.rejects(resource.release(), (error) => error === releaseFailure);
  await assert.rejects(stack.shutdown(), (error) => (
    error instanceof AggregateError
    && error.errors.length === 1
    && error.errors[0] === releaseFailure
  ));
});

test("rejects new work and resources after shutdown begins", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const stack = createDesktopResourceStack({ generation: 1 });
  stack.register("blocked", () => blocked);

  const shutdown = stack.shutdown();

  assert.equal(stack.accepting(), false);
  assert.throws(() => stack.assertAccepting("local-backend:start"), /unavailable/u);
  assert.throws(() => stack.register("late", () => {}), /after shutdown/u);
  release();
  await shutdown;
});

test("seals admission before dependency cleanup starts", async () => {
  const stack = createDesktopResourceStack({ generation: 1 });
  let released = false;
  stack.register("resource", () => { released = true; });

  stack.seal();

  assert.equal(stack.phase(), "closing");
  assert.equal(released, false);
  assert.throws(() => stack.assertAccepting("late-work"), /unavailable/u);
  await stack.shutdown();
  assert.equal(released, true);
});
