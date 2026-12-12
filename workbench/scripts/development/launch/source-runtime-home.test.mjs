import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceRuntimeHome } from "./source-runtime-home.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "source-home-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktreeRoot = path.join(root, "checkout");
  mkdirSync(worktreeRoot);
  const runtimeExecutable = path.join(root, "app-server");
  writeFileSync(runtimeExecutable, "runtime-v1");
  return { root, worktreeRoot, runtimeExecutable, dataRoot: path.join(root, "app-data") };
}

test("preparation homes isolate canonical worktrees and actual Runtime bytes", (t) => {
  const f = fixture(t);
  const first = sourceRuntimeHome(f);
  assert.match(first, /source-preparation[/\\]development[/\\][a-f0-9]{16}[/\\][a-f0-9]{64}$/);
  assert.equal(existsSync(path.join(f.dataRoot, "codex-home")), false);
  assert.equal(sourceRuntimeHome(f), first);
  const other = path.join(f.root, "another-checkout");
  mkdirSync(other);
  assert.notEqual(sourceRuntimeHome({ ...f, worktreeRoot: other }), first);
  writeFileSync(f.runtimeExecutable, "runtime-v2");
  assert.notEqual(sourceRuntimeHome(f), first);
});

test("preparation refuses symlink storage and missing Runtime before launch", (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, f.dataRoot, "dir");
  assert.throws(() => sourceRuntimeHome(f), /symlink/);
  assert.throws(() => sourceRuntimeHome({ ...f, runtimeExecutable: path.join(f.root, "missing") }));
});
