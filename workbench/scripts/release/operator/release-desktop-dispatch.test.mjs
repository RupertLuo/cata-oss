import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sourceUrl = new URL("../release-desktop.ps1", import.meta.url);

test("desktop release performs one exact orchestrator dispatch without a local authorization receipt", async () => {
  const source = await readFile(sourceUrl, "utf8");
  assert.equal((source.match(/workflow", "run"/gu) ?? []).length, 1);
  assert.match(source, /desktop-release\.yml/u);
  assert.match(source, /release_tag=/u);
  assert.match(source, /release_ref=/u);
  assert.doesNotMatch(source, /windows_signing_authorization_id|simplysign-fresh-session\.ps1|-Mode Authorize|sign.?out/iu);
  assert.doesNotMatch(source, /desktop-release-(?:windows|macos)\.yml/iu);
});

test("default mode dispatches and exits; Wait follows only that run and Open is optional", async () => {
  const source = await readFile(sourceUrl, "utf8");
  assert.match(source, /\[switch\]\$Wait/u);
  assert.match(source, /\[switch\]\$Open/u);
  assert.match(source, /if \(\$Wait\)[\s\S]*"run", "watch", \$runId, "--exit-status"/u);
  assert.match(source, /Start-Process/u);
  assert.match(source, /Actions run:/u);
  assert.match(source, /Draft release:/u);
});

test("operator can request signed packages without publishing the release", async () => {
  const source = await readFile(sourceUrl, "utf8");
  assert.match(source, /\[switch\]\$PackageOnly/u);
  assert.match(source, /"package_only=\$\(\$PackageOnly\.IsPresent\.ToString\(\)\.ToLowerInvariant\(\)\)"/u);
});

test("entrypoint excludes heavyweight local and split-platform production paths", async () => {
  const source = await readFile(sourceUrl, "utf8");
  for (const forbidden of [
    /Runtime Release/iu,
    /artifact download/iu,
    /gh release download/iu,
    /scp /iu,
    /Invoke-Mac/u,
    /desktop-release-windows\.yml/iu,
    /desktop-release-macos\.yml/iu,
  ]) assert.doesNotMatch(source, forbidden);
});
