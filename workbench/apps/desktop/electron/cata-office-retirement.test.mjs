import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const electronRoot = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(electronRoot, "..");

test("Cata Office is the only desktop Office editor execution path", async () => {
  const [main, preload, documentPreview] = await Promise.all([
    readFile(new URL("./main.mjs", import.meta.url), "utf8"),
    readFile(new URL("./preload.cjs", import.meta.url), "utf8"),
    readFile(path.join(desktopRoot, "src/features/preview/DocumentPreview.tsx"), "utf8"),
  ]);

  assert.match(main, /registerCataOfficeEditorIpc/u);
  assert.doesNotMatch(main, /office-preview:result|officecli-watch|officecli-launcher/iu);
  // The final preview lease must delegate its dirty/save decision to the
  // format-specific editor runtime. Passing this callback under any other key
  // silently falls back to the host's permissive default and destroys edits.
  assert.match(
    main,
    /createCataOfficeEditorHost\(\{[\s\S]*?closeGuard:\s*runtime\.requestClose[\s\S]*?\}\)/u,
  );
  assert.doesNotMatch(
    main,
    /createCataOfficeEditorHost\(\{[\s\S]*?requestClose:\s*runtime\.requestClose/u,
  );
  assert.match(preload, /cataOffice:\s*\{/u);
  assert.doesNotMatch(preload, /office-preview|officecli/iu);
  assert.match(documentPreview, /CataOfficeEditorPreview/u);
  assert.doesNotMatch(documentPreview, /OfficecliWatchWebview|officecli/iu);

  for (const retiredModule of [
    "officecli-watch.mjs",
    "officecli-watch.test.mjs",
    "officecli-launcher.mjs",
    "officecli-launcher.test.mjs",
    "office-preview.mjs",
    "office-preview.test.mjs",
  ]) {
    await assert.rejects(access(path.join(electronRoot, retiredModule)), { code: "ENOENT" });
  }
});
