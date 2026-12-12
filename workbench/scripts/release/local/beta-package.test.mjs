import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);

test("manual Beta builds stay on local signing hosts and never write a publish contract", async () => {
  const [common, windows, macos, runbook] = await Promise.all([
    readFile(new URL("scripts/release/local/release-stage-common.mjs", root), "utf8"),
    readFile(new URL("scripts/release/local/build-windows-release.mjs", root), "utf8"),
    readFile(new URL("scripts/release/local/build-macos-release.mjs", root), "utf8"),
    readFile(new URL("docs/300-operations/350-desktop-release.md", root), "utf8"),
  ]);

  assert.match(common, /--git-common-dir/u);
  assert.match(common, /Beta packages must be built from a named development branch/u);
  for (const source of [windows, macos]) {
    assert.match(source, /option\("beta-version"\)/u);
    assert.match(source, /requireTag: !betaVersion/u);
    assert.match(source, /CATALYST_BETA_PACKAGE: "1"/u);
    assert.match(source, /CATALYST_DESKTOP_VERSION_OVERRIDE: version/u);
    assert.match(source, /if \(!beta\) \{[\s\S]*writeExpectedRelease/u);
    assert.doesNotMatch(source, /gh workflow|upload-artifact/iu);
  }
  assert.match(runbook, /apps\/desktop\/out/u);
  assert.doesNotMatch(
    runbook.slice(
      runbook.indexOf("## 开发分支 Beta 打包"),
      runbook.indexOf("## GitHub Actions 发布"),
    ),
    /gh workflow|Actions Artifact|FaynoSync.*publish/u,
  );
});
