import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  desktopRuntimePathsEqual,
  prepareDesktopRuntime,
} from "./desktop-runtime-coordinator.mjs";
import { completedChild, createFixture } from "./desktop-runtime-coordinator.fixture.mjs";

test("accepts Windows extended-length paths returned by the runtime installer", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await createFixture(t);
  fixture.resolution = {
    ...fixture.resolution,
    resolutionPath: path.toNamespacedPath(fixture.resolution.resolutionPath),
    leasePath: path.toNamespacedPath(fixture.resolution.leasePath),
    components: Object.fromEntries(Object.entries(fixture.resolution.components).map(([name, componentRoot]) => (
      [name, path.toNamespacedPath(componentRoot)]
    ))),
  };
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => completedChild(fixture),
  });
  assert.equal(
    result.resolution.resolutionPath,
    path.toNamespacedPath(path.join(fixture.runtimeRoot, "resolution.json")),
  );
  await result.release();
  assert.equal(result.released, true);
});

test("accepts case-equivalent Windows paths returned by the runtime installer", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await createFixture(t);
  const changeCase = (value) => value.replace(fixture.runtimeRoot, fixture.runtimeRoot.toUpperCase());
  fixture.resolution = {
    ...fixture.resolution,
    resolutionPath: changeCase(fixture.resolution.resolutionPath),
    leasePath: changeCase(fixture.resolution.leasePath),
    components: Object.fromEntries(Object.entries(fixture.resolution.components).map(
      ([name, value]) => [name, changeCase(value)],
    )),
  };
  const result = await prepareDesktopRuntime({
    ...fixture.options,
    spawnImpl: () => completedChild(fixture),
  });
  await result.release();
  assert.equal(result.released, true);
});

test("compares Windows namespaced and case-equivalent Runtime component paths", {
  skip: process.platform !== "win32",
}, () => {
  const ordinary = "C:\\Users\\Example\\Cata\\runtime-components\\funasr";
  assert.equal(desktopRuntimePathsEqual(path.toNamespacedPath(ordinary), ordinary), true);
  assert.equal(desktopRuntimePathsEqual(ordinary.toUpperCase(), ordinary), true);
});
