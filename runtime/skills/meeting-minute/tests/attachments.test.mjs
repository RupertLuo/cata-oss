import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_ROOT = fileURLToPath(new URL("..", import.meta.url));
const RULE_FILES = ["review-workflow.md", "transcript-and-content.md", "research.md", "output-format.md"];

async function temporarySkill(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "meeting-minute-attachments-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillRoot = path.join(root, "skill");
  for (const name of ["scripts", "references"]) {
    await cp(path.join(SKILL_ROOT, name), path.join(skillRoot, name), { recursive: true });
  }
  const { executeCommand } = await import(pathToFileURL(path.join(skillRoot, "scripts/workflow.mjs")));
  const inputPath = path.join(root, "meeting.txt");
  await writeFile(inputPath, "开会。");
  return { root, skillRoot, executeCommand, inputPath };
}

test("attachment-only deployment resolves scripts and rules without a materialized SKILL.md", async (t) => {
  const fixture = await temporarySkill(t);
  const run = await fixture.executeCommand(["init", "--input", fixture.inputPath, "--workspace-root", fixture.root]);
  const command = (name, ...args) => fixture.executeCommand([name, "--workspace", run.workspace, ...args]);
  await command("begin", "--phase", "transcript");
  const prepared = await command("prepare-source", "--text", fixture.inputPath);
  const paths = prepared.next_action.artifact_paths;
  const coverage = JSON.parse(await readFile(paths.source_coverage, "utf8"));
  coverage.units[0].trusted_ids = ["T0001"];
  await writeFile(paths.source_coverage, JSON.stringify(coverage));
  await writeFile(paths.trusted_transcript, "<!-- T0001 -->\n开会。\n");
  await writeFile(paths.research_notes, "# 核查记录\n");
  const staged = await command("stage-attempt");
  assert.equal(staged.next_action.actor, "validator");
  assert.equal((await fixture.executeCommand([...staged.next_action.complete_review_command, "--result", "passed"])).next_action.phase, "detailed");
});

test("initialization requires each rule attachment without pinning its bytes during a run", async (t) => {
  for (const name of RULE_FILES) await t.test(name, async (t) => {
    const fixture = await temporarySkill(t);
    const initialize = () => fixture.executeCommand(["init", "--input", fixture.inputPath, "--workspace-root", fixture.root]);
    const run = await initialize();
    const pathname = path.join(fixture.skillRoot, "references", name);
    await writeFile(pathname, "# Revised deployed rule\n");
    assert.equal((await fixture.executeCommand(["status", "--workspace", run.workspace])).next_action.action, "begin_phase");
    await rm(pathname);
    await assert.rejects(initialize(), /does not exist|ENOENT|attachment|rule/iu);
  });
});
