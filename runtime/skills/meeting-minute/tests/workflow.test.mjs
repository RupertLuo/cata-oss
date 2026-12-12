import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { executeCommand } from "../scripts/workflow.mjs";
import * as workflowModule from "../scripts/workflow.mjs";
import * as validatorModule from "../scripts/validators.mjs";

const FILE_SUBSTITUTE = "file lifecycle substitute, not a Word document";

async function fixture(t, { input = "开会。", outputs } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "meeting-minute-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = path.join(root, "meeting.txt");
  await writeFile(inputPath, input);
  const args = ["init", "--input", inputPath, "--workspace-root", root];
  if (outputs) args.push("--outputs", outputs);
  const run = await executeCommand(args);
  const workspace = run.workspace;
  let completion;
  const command = async (name, ...args) => {
    const result = await executeCommand(name === "complete-review" && completion
      ? [...completion, ...args] : [name, "--workspace", workspace, ...args]);
    if (result.next_action.complete_review_command) completion = result.next_action.complete_review_command;
    return result;
  };
  return { root, input, inputPath, run, workspace, command };
}

async function transcript(f, text = "<!-- T0001 -->\n开会。\n") {
  await f.command("begin", "--phase", "transcript");
  const prepared = await f.command("prepare-source", "--text", f.inputPath);
  const paths = prepared.next_action.artifact_paths;
  const coverage = JSON.parse(await readFile(paths.source_coverage, "utf8"));
  for (const row of coverage.units) row.trusted_ids = [...text.matchAll(/<!-- (T\d+) -->/gu)].map((m) => m[1]);
  await writeFile(paths.source_coverage, JSON.stringify(coverage));
  await writeFile(paths.trusted_transcript, text);
  await writeFile(paths.research_notes, "# 核查记录\n");
  return paths;
}

async function detailed(f, {
  frozen = "<!-- source:T0001 -->\n开会。\n",
  sectioned = `# 会议纪要\n\n${frozen}`,
  draft = sectioned.replace(/<!-- source:T\d+(?:,T\d+)* -->\n/gu, ""),
  removed = "# 删除复核\n",
} = {}) {
  const run = await f.command("begin", "--phase", "detailed");
  const paths = run.next_action.artifact_paths;
  for (const [role, text] of Object.entries({ frozen_body: frozen, sectioned_body: sectioned, detailed_draft: draft, removed_noise: removed })) {
    await writeFile(paths[role], text);
  }
  return paths;
}

// Supplied review outcomes test command control, not independent AI acceptance.
async function pass(f) {
  assert.equal((await f.command("stage-attempt")).next_action.actor, "validator");
  return f.command("complete-review", "--result", "passed");
}

test("resume replaces unfinished reviews and rejects their late results even for unchanged drafts", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.command("resume")).next_action.action, "begin_phase");
  const paths = await transcript(f);
  const original = await readFile(paths.trusted_transcript);
  const old = (await f.command("stage-attempt")).next_action.complete_review_command;
  await assert.rejects(f.command("stage-attempt"), /awaiting/iu);
  const resumed = await f.command("resume");
  assert.equal(resumed.next_action.action, "repair");
  assert.deepEqual(await readFile(paths.trusted_transcript), original);
  await assert.rejects(f.command("complete-review", "--result", "passed"), /review|awaiting/iu);
  const replacement = (await f.command("stage-attempt")).next_action.complete_review_command;
  assert.ok(Array.isArray(replacement));
  await assert.rejects(executeCommand([...old, "--result", "passed"]), /review.*(?:stale|current)|superseded/iu);
  assert.deepEqual((await f.command("status")).next_action.complete_review_command, replacement);
  assert.equal((await executeCommand([...replacement, "--result", "passed"])).next_action.phase, "detailed");
  await assert.rejects(executeCommand([...old, "--result", "failed", "--findings", "迟到问题"]), /review|validation/iu);
  assert.equal((await f.command("status")).next_action.phase, "detailed");
});

test("recovery preserves drafts but invalidates an edited phase and every dependent output", async (t) => {
  const f = await fixture(t, { outputs: "detailed,brief,redacted" });
  await transcript(f);
  await pass(f);
  const detail = await detailed(f);
  await pass(f);
  const brief = (await f.command("begin", "--phase", "derived")).next_action.artifact_paths.brief_draft;
  await writeFile(brief, "# 会议纪要\n\n开会。\n");
  const redacted = (await pass(f)).next_action.artifact_paths.redacted_draft;
  await writeFile(redacted, "# 会议纪要\n\n开会。\n");
  await pass(f);
  const outputs = (await f.command("begin", "--phase", "delivery")).next_action.artifact_paths;
  for (const pathname of Object.values(outputs)) await writeFile(pathname, FILE_SUBSTITUTE);
  await pass(f);
  // Explicitly revoke before editing an approved draft. No file is removed or rewritten by resume.
  let run = await f.command("resume", "--phase", "detailed");
  assert.equal(run.next_action.phase, "detailed");
  assert.equal(run.next_action.action, "repair");
  await assert.rejects(f.command("cleanup"), /complete|unfinished/iu);
  for (const pathname of Object.values(outputs)) assert.equal(await readFile(pathname, "utf8"), FILE_SUBSTITUTE);
  await writeFile(detail.detailed_draft, "# 会议纪要\n\n开会。\n\n");
  await pass(f);
  run = await f.command("begin", "--phase", "derived");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief_draft"]);
  const briefReview = (await f.command("stage-attempt")).next_action.complete_review_command;
  run = await executeCommand([...briefReview, "--result", "passed"]);
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["redacted_draft"]);
  const interruptedRedacted = (await f.command("stage-attempt")).next_action.complete_review_command;
  await assert.rejects(executeCommand([...briefReview, "--result", "passed"]), /review.*stale/iu);
  run = await f.command("resume");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["redacted_draft"]);
  assert.equal(run.next_action.reference_paths.brief_draft, brief);
  const redactedReview = (await f.command("stage-attempt")).next_action.complete_review_command;
  await assert.rejects(executeCommand([...interruptedRedacted, "--result", "passed"]), /stale/iu);
  // An upstream edit during a downstream review forces recovery from the earliest changed phase.
  await writeFile(brief, "# 会议纪要\n\n开会。\n\n");
  await assert.rejects(executeCommand([...redactedReview, "--result", "passed"]), /stale/iu);
  run = await f.command("resume", "--phase", "delivery");
  assert.equal(run.next_action.phase, "derived");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief_draft"]);
  await pass(f);
  await pass(f);
  run = await f.command("begin", "--phase", "delivery");
  assert.deepEqual(run.next_action.artifact_paths, outputs);
  const old = (await f.command("stage-attempt")).next_action.complete_review_command;
  run = await f.command("resume");
  assert.deepEqual(run.next_action.artifact_paths, outputs);
  const fresh = (await f.command("stage-attempt")).next_action.complete_review_command;
  await assert.rejects(executeCommand([...old, "--result", "passed"]), /stale/iu);
  await executeCommand([...fresh, "--result", "passed"]);
  await writeFile(outputs.brief, "modified Word");
  run = await f.command("resume");
  assert.equal(run.next_action.phase, "delivery");
  assert.deepEqual(run.next_action.artifact_paths, outputs);
  assert.equal((await pass(f)).next_action.action, "cleanup");
  await f.command("cleanup");
  assert.equal(await readFile(f.inputPath, "utf8"), f.input);
  assert.equal(await readFile(outputs.brief, "utf8"), "modified Word");
});

test("resume restarts damaged source preparation and never mixes a changed original", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.command("resume", "--phase", "delivery"), /unfinished|previous/iu);
  await f.command("begin", "--phase", "transcript");
  assert.equal((await f.command("resume")).next_action.action, "prepare_source");
  let run = await f.command("prepare-source", "--text", f.inputPath);
  await writeFile(run.artifacts.source_units, "interrupted write");
  run = await f.command("resume");
  assert.equal(run.next_action.action, "prepare_source");
  run = await f.command("prepare-source", "--text", f.inputPath);
  assert.equal(await readFile(run.artifacts.source_text, "utf8"), f.input);
  const paths = run.next_action.artifact_paths;
  const coverage = JSON.parse(await readFile(paths.source_coverage, "utf8"));
  coverage.units[0].trusted_ids = ["T0001"];
  await writeFile(paths.source_coverage, JSON.stringify(coverage));
  await writeFile(paths.trusted_transcript, "<!-- T0001 -->\n开会。\n");
  await writeFile(paths.research_notes, "# 核查记录\n");
  const review = (await f.command("stage-attempt")).next_action.complete_review_command;
  await writeFile(f.inputPath, "另一场会议。");
  await assert.rejects(executeCommand([...review, "--result", "passed"]), /Input.*changed/iu);
  await assert.rejects(f.command("resume"), /Input.*changed/iu);
  assert.equal((await f.command("status")).next_action.action, "wait");
  await writeFile(f.inputPath, f.input);
  run = await f.command("block", "--reason", "独立复核能力暂时不可用");
  assert.equal(run.next_action.action, "wait");
  run = await f.command("resume");
  assert.equal(run.next_action.action, "repair");
  await pass(f);
  await detailed(f);
  await pass(f);
  await writeFile(paths.source_text, "损坏的基准");
  run = await f.command("resume");
  assert.equal(run.next_action.action, "prepare_source");
  await assert.rejects(f.command("begin", "--phase", "derived"), /not complete/iu);
  await f.command("prepare-source", "--text", f.inputPath);
  assert.equal(await readFile(paths.source_text, "utf8"), f.input);
});

test("recovery and cleanup refuse changed ownership, aliased files and unrelated workspace contents", async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.workspace, ".meeting-minute-run");
  const owner = await readFile(marker);
  await writeFile(marker, "different owner");
  await assert.rejects(f.command("resume"), /ownership|marker/iu);
  await assert.rejects(f.command("begin", "--phase", "transcript"), /ownership|marker/iu);
  await writeFile(marker, owner);
  const alias = path.join(f.root, "meeting-minute-alias");
  await symlink(f.workspace, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(executeCommand(["resume", "--workspace", alias]), /non-symlink|manifest|alias/iu);
  await f.command("begin", "--phase", "transcript");
  const source = path.join(f.workspace, "source-text.txt");
  const userFile = path.join(f.root, "user.txt");
  await writeFile(userFile, "用户独立资料");
  await link(userFile, source);
  await assert.rejects(f.command("prepare-source", "--text", f.inputPath), /link|alias/iu);
  assert.equal(await readFile(userFile, "utf8"), "用户独立资料");
  await rm(source);
  const unknown = path.join(f.workspace, "personal-notes.txt");
  await writeFile(unknown, "不得清理");
  await assert.rejects(f.command("abandon"), /unknown|unowned|unrecognized/iu);
  assert.equal(await readFile(unknown, "utf8"), "不得清理");
  await rm(unknown);
  await f.command("abandon");
  assert.equal(await readFile(f.inputPath, "utf8"), f.input);
});

test("extracted source recovery exposes its safe destination and preserves the original", async (t) => {
  const f = await fixture(t, { input: "opaque document lifecycle substitute" });
  let run = await f.command("begin", "--phase", "transcript");
  const extracted = run.next_action.artifact_paths.source_text;
  await writeFile(extracted, "已经完整提取的正文。");
  await f.command("prepare-source", "--text", extracted, "--extracted", "true");
  await writeFile(extracted, "中断后损坏");
  run = await f.command("resume");
  assert.equal(run.next_action.action, "prepare_source");
  assert.equal(run.next_action.artifact_paths.source_text, extracted);
  await writeFile(extracted, "重新完整提取的正文。");
  await f.command("prepare-source", "--text", extracted, "--extracted", "true");
  assert.equal(await readFile(f.inputPath, "utf8"), f.input);
  await f.command("abandon");
});

test("normal responses expose only current instructions and plain absolute paths", async (t) => {
  const f = await fixture(t);
  await transcript(f);
  for (const run of [f.run, await f.command("stage-attempt")]) {
    assert.deepEqual(Object.keys(run).sort(), ["input_path", "next_action", "required_internal_outputs", "selected_outputs", "workspace"]);
    assert.doesNotMatch(JSON.stringify(run), /"(?:run_id|attempt|sha256|contract_hash|phases|receipt_path)":/u);
    for (const paths of [run.next_action.artifact_paths, run.next_action.reference_paths]) {
      for (const pathname of Object.values(paths ?? {})) assert.equal(path.isAbsolute(pathname), true);
    }
  }
});

test("phase order and mechanical coverage failure require repair before independent review", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.command("begin", "--phase", "detailed"), /previous phase|transcript/iu);
  await assert.rejects(f.command("complete-review", "--result", "passed"), /review|progress|stage|phase/iu);
  const paths = await transcript(f);
  await assert.rejects(f.command("begin", "--phase", "transcript"), /cannot begin|in_progress/iu);
  await assert.rejects(f.command("stage-attempt", "--phase", "transcript"), /unknown option.*phase/iu);
  const coverage = JSON.parse(await readFile(paths.source_coverage, "utf8"));
  coverage.units[0].trusted_ids = [];
  await writeFile(paths.source_coverage, JSON.stringify(coverage));
  const run = await f.command("stage-attempt");
  assert.equal(run.next_action.actor, "runner");
  assert.equal(run.next_action.action, "repair");
  assert.match(JSON.stringify(run.next_action.findings), /destination|source|coverage/iu);
  assert.deepEqual((await f.command("resume")).next_action.findings, run.next_action.findings);
  await assert.rejects(f.command("complete-review", "--result", "passed"), /review|awaiting|stage/iu);
  coverage.units[0].trusted_ids = ["T0001"];
  await writeFile(paths.source_coverage, JSON.stringify(coverage));
  assert.equal((await pass(f)).next_action.phase, "detailed");
});

test("source coverage rejects missing units, unknown destinations and duplicate units", async (t) => {
  for (const [label, mutate] of [
    ["missing unit", (c) => c.units.pop()],
    ["unknown trusted ID", (c) => { c.units[0].trusted_ids = ["T9999"]; }],
    ["duplicate unit", (c) => c.units.push(c.units[0])],
  ]) await t.test(label, async (t) => {
    const f = await fixture(t, { input: "原文。".repeat(1000) });
    const paths = await transcript(f);
    const coverage = JSON.parse(await readFile(paths.source_coverage, "utf8"));
    assert.ok(coverage.units.length > 1);
    mutate(coverage);
    await writeFile(paths.source_coverage, JSON.stringify(coverage));
    const run = await f.command("stage-attempt");
    assert.equal(run.next_action.action, "repair");
    assert.match(JSON.stringify(run.next_action.findings), /source|trusted|coverage/iu);
  });
});

test("detailed checks retain missing-body, order, heading and removal negatives", async (t) => {
  const trusted = "<!-- T0001 -->\n只有安全评审通过后才上线，不是九月直接上线。\n\n<!-- T0002 -->\n另一观点反对当前方案，法务意见仍未解决。\n";
  const first = "<!-- source:T0001 -->\n只有安全评审通过后才上线，不是九月直接上线。\n";
  const second = "<!-- source:T0002 -->\n另一观点反对当前方案，法务意见仍未解决。\n";
  const frozen = `${first}\n${second}`;
  for (const [label, overrides, expected] of [
    ["missing final body", { draft: "# 上线条件\n\n只有安全评审通过后才上线，不是九月直接上线。\n" }, /missing sectioned content/iu],
    ["frozen out of original order", { frozen: `${second}\n${first}` }, /frozen.*order|source.*order/iu],
    ["final body out of section order", { draft: "# 上线条件\n\n另一观点反对当前方案，法务意见仍未解决。\n\n只有安全评审通过后才上线，不是九月直接上线。\n" }, /missing sectioned content/iu],
    ["ATX heading in frozen body", { frozen: `${first}# 关键条件不得遗漏。\n\n${second}` }, /frozen.*heading/iu],
    ["setext heading in frozen body", { frozen: `${first}---\n\n${second}` }, /frozen.*heading/iu],
    ["changed section paragraph", { sectioned: "# 上线条件\n\n<!-- source:T0001 -->\n九月直接上线。\n\n" + second }, /frozen paragraph|sectioned paragraph/iu],
    ["unaccounted paragraph", { frozen: first }, /Unaccounted trusted IDs/iu],
    ["invalid removal reason", { frozen: first, removed: "- T0002 | irrelevant\n" }, /invalid reasons/iu],
    ["retained and removed overlap", { removed: "- T0002 | filler\n" }, /overlap/iu],
    ["internal marker leak", { draft: `# 会议纪要\n\n${frozen}` }, /internal coverage markers/iu],
  ]) await t.test(label, async (t) => {
    const f = await fixture(t, { input: trusted.replace(/<!-- T\d+ -->\n/gu, "") });
    await transcript(f, trusted);
    await pass(f);
    await detailed(f, { frozen, ...overrides });
    const run = await f.command("stage-attempt");
    assert.equal(run.next_action.action, "repair");
    assert.match(JSON.stringify(run.next_action.findings), expected);
  });
});

test("changed reviewed artifacts and completed upstream content reject stale approval", async (t) => {
  const f = await fixture(t);
  const paths = await transcript(f);
  await f.command("stage-attempt");
  await writeFile(paths.trusted_transcript, "<!-- T0001 -->\n闭会。\n");
  const repair = await f.command("complete-review", "--result", "passed");
  assert.equal(repair.next_action.action, "repair");
  assert.match(JSON.stringify(repair.next_action.findings), /artifact|staged|changed/iu);
  await pass(f);
  await writeFile(paths.trusted_transcript, "<!-- T0001 -->\n开会。\n");
  assert.equal((await f.command("status")).next_action.action, "wait");
  await assert.rejects(f.command("begin", "--phase", "detailed"), /stale|changed/iu);
});

test("prepare-source preserves bytes and refuses unrelated, repeated and changed input", async (t) => {
  const input = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("开会。😀\r\n")]);
  const f = await fixture(t, { input });
  await f.command("begin", "--phase", "transcript");
  const unrelated = path.join(f.root, "unrelated.txt");
  await writeFile(unrelated, "另一场会议。");
  await assert.rejects(f.command("prepare-source", "--text", unrelated), /input|source|lineage/iu);
  await assert.rejects(f.command("prepare-source", "--text", unrelated, "--extracted", "true"), /inside.*workspace/iu);
  const prepared = await f.command("prepare-source", "--text", f.inputPath);
  assert.deepEqual(await readFile(prepared.artifacts.source_text), input);
  const units = JSON.parse(await readFile(prepared.artifacts.source_units, "utf8"));
  assert.equal(units.source_length, Array.from(input.toString("utf8")).length);
  assert.equal(units.units.map((unit) => unit.text).join(""), input.toString("utf8"));
  await assert.rejects(f.command("prepare-source", "--text", f.inputPath), /already.*prepared/iu);
  const changed = await fixture(t);
  await changed.command("begin", "--phase", "transcript");
  await writeFile(changed.inputPath, "闭会。");
  await assert.rejects(changed.command("prepare-source", "--text", changed.inputPath), /Input file changed/iu);
  assert.equal((await changed.command("status")).next_action.action, "wait");
});

test("invalid UTF-8 is rejected before writing a source baseline", async (t) => {
  const f = await fixture(t, { input: Buffer.from([0xc3, 0x28]) });
  await f.command("begin", "--phase", "transcript");
  await assert.rejects(f.command("prepare-source", "--text", f.inputPath), /valid UTF-8/u);
  assert.equal((await f.command("status")).next_action.action, "prepare_source");
  await assert.rejects(stat(path.join(f.workspace, "source-text.txt")), { code: "ENOENT" });
});

test("block and resume retain the current phase", async (t) => {
  const f = await fixture(t);
  await f.command("begin", "--phase", "transcript");
  const run = await f.command("block", "--reason", "输入暂时不可读");
  assert.equal(run.next_action.action, "wait");
  assert.equal(run.next_action.phase, "transcript");
  assert.match(run.next_action.reason, /输入暂时不可读/u);
  assert.equal((await f.command("resume")).next_action.action, "prepare_source");
});

test("delivery blocked by unavailable visual review preserves Word and requires a fresh review after resume", async (t) => {
  const f = await fixture(t, { outputs: "detailed" });
  await transcript(f);
  await pass(f);
  await detailed(f);
  await pass(f);
  await f.command("begin", "--phase", "derived");
  const outputs = (await f.command("begin", "--phase", "delivery")).next_action.artifact_paths;
  // File lifecycle only: simulated review outcomes do not prove actual image inspection.
  await writeFile(outputs.detailed, FILE_SUBSTITUTE);
  const old = (await f.command("stage-attempt")).next_action.complete_review_command;
  const reason = "视觉未验收：当前图像查看能力不可用，无法实际查看渲染页面";
  const blocked = await f.command("block", "--reason", reason);
  assert.equal(blocked.next_action.action, "wait");
  assert.equal(blocked.next_action.phase, "delivery");
  assert.equal(blocked.next_action.reason, reason);
  await assert.rejects(executeCommand([...old, "--result", "passed"]), /awaiting validation/iu);
  await assert.rejects(f.command("cleanup"), /delivery phase complete/iu);
  assert.equal(await readFile(outputs.detailed, "utf8"), FILE_SUBSTITUTE);

  const resumed = await f.command("resume");
  assert.equal(resumed.next_action.phase, "delivery");
  assert.equal(resumed.next_action.action, "repair");
  assert.deepEqual(resumed.next_action.artifact_paths, outputs);
  await assert.rejects(executeCommand([...old, "--result", "passed"]), /awaiting validation/iu);
  await assert.rejects(f.command("cleanup"), /delivery phase complete/iu);
  const fresh = (await f.command("stage-attempt")).next_action.complete_review_command;
  assert.notDeepEqual(fresh, old);
  await assert.rejects(executeCommand([...old, "--result", "passed"]), /review.*stale/iu);
  assert.deepEqual((await f.command("status")).next_action.complete_review_command, fresh);
  assert.equal((await executeCommand([...fresh, "--result", "passed"])).next_action.action, "cleanup");
  await f.command("cleanup");
  assert.equal(await readFile(outputs.detailed, "utf8"), FILE_SUBSTITUTE);
  assert.equal(await readFile(f.inputPath, "utf8"), f.input);
});

test("cleanup and abandon protect input, existing files and workspace ownership", async (t) => {
  const f = await fixture(t);
  const existing = path.join(f.root, "existing-user-file.txt");
  await writeFile(existing, "保留用户文件");
  await assert.rejects(f.command("cleanup"), /delivery|complete|unfinished/iu);
  await assert.rejects(executeCommand(["abandon", "--workspace", f.root]), /manifest|ownership|workspace/iu);
  const marker = path.join(f.workspace, ".meeting-minute-run");
  const owner = await readFile(marker);
  await writeFile(marker, "wrong owner");
  await assert.rejects(f.command("abandon"), /ownership|marker|owned/iu);
  assert.equal((await stat(f.workspace)).isDirectory(), true);
  await writeFile(marker, owner);
  await f.command("abandon");
  await assert.rejects(stat(f.workspace), { code: "ENOENT" });
  assert.equal(await readFile(f.inputPath, "utf8"), f.input);
  assert.equal(await readFile(existing, "utf8"), "保留用户文件");
});

test("schema v2 through v5 runs stop without mutation and remain safely abandonable", async (t) => {
  for (const version of [2, 3, 4, 5]) await t.test(`schema ${version}`, async (t) => {
    const f = await fixture(t);
    const manifestPath = path.join(f.workspace, "run-state.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.schema_version = version;
    const bytes = JSON.stringify(manifest);
    await writeFile(manifestPath, bytes);
    await assert.rejects(f.command("status"), /manifest.*invalid|schema/iu);
    await assert.rejects(f.command("begin", "--phase", "transcript"), /manifest.*invalid|schema/iu);
    assert.equal(await readFile(manifestPath, "utf8"), bytes);
    await f.command("abandon");
    await assert.rejects(stat(f.workspace), { code: "ENOENT" });
    assert.equal(await readFile(f.inputPath, "utf8"), f.input);
  });
});

test("abandon preserves legacy input and output paths contained in its workspace", async (t) => {
  for (const protectedRole of ["input", "output"]) await t.test(protectedRole, async (t) => {
    const f = await fixture(t);
    const directory = path.join(f.workspace, "protected");
    await mkdir(directory);
    const protectedFile = path.join(directory, "user-file.txt");
    await writeFile(protectedFile, "必须保留");
    const manifestPath = path.join(f.workspace, "run-state.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.schema_version = 3;
    if (protectedRole === "input") manifest.input_path = protectedFile;
    else manifest.output_directories.detailed = directory;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await assert.rejects(f.command("abandon"), /Refusing removal containing input, output/iu);
    assert.equal(await readFile(protectedFile, "utf8"), "必须保留");
    assert.equal((await stat(f.workspace)).isDirectory(), true);
  });
});

test("selected multiversion outputs remain available and modified Word blocks cleanup", async (t) => {
  const f = await fixture(t, { outputs: "detailed,brief,redacted" });
  await transcript(f);
  await pass(f);
  await detailed(f);
  await pass(f);
  let run = await f.command("begin", "--phase", "derived");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief_draft"]);
  const briefPath = run.next_action.artifact_paths.brief_draft;
  await writeFile(briefPath, "# 会议纪要\n\n开会。\n");
  run = await f.command("stage-attempt");
  assert.equal(run.next_action.actor, "validator");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief_draft"]);
  await assert.rejects(f.command("begin", "--phase", "delivery"), /derived.*not complete/iu);
  run = await f.command("complete-review", "--result", "failed", "--findings", "精简版遗漏条件");
  assert.equal(run.next_action.action, "repair");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief_draft"]);
  await writeFile(briefPath, "# 会议纪要\n\n开会。\n\n");
  run = await pass(f);
  assert.equal(run.next_action.action, "produce");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["redacted_draft"]);
  assert.equal(run.next_action.reference_paths.brief_draft, briefPath);
  const redactedPath = run.next_action.artifact_paths.redacted_draft;
  await writeFile(redactedPath, "# 会议纪要\n\n开会。\n");
  await f.command("stage-attempt");
  run = await f.command("complete-review", "--result", "failed", "--findings", "脱敏版仍有组合识别风险");
  assert.equal(run.next_action.action, "repair");
  assert.deepEqual(run.next_action.artifact_paths, { redacted_draft: redactedPath });
  assert.equal(run.next_action.reference_paths.brief_draft, briefPath);
  await writeFile(redactedPath, "# 会议纪要\n\n开会。\n\n");
  await pass(f);
  run = await f.command("begin", "--phase", "delivery");
  const outputs = run.next_action.artifact_paths;
  assert.deepEqual(outputs, {
    detailed: path.join(f.root, "【会议纪要·详细版】meeting.docx"),
    brief: path.join(f.root, "【会议纪要·精简版】meeting.docx"),
    redacted: path.join(f.root, "【会议纪要·脱敏版】会议纪要.docx"),
  });
  // Only a file-lifecycle substitute; this does not verify actual Word documents.
  for (const pathname of Object.values(outputs)) await writeFile(pathname, FILE_SUBSTITUTE);
  await f.command("stage-attempt");
  await writeFile(outputs.brief, "changed during review");
  run = await f.command("complete-review", "--result", "passed");
  assert.equal(run.next_action.action, "repair");
  assert.deepEqual(run.next_action.artifact_paths, outputs);
  await writeFile(outputs.brief, FILE_SUBSTITUTE);
  run = await f.command("stage-attempt");
  assert.equal(run.next_action.actor, "validator");
  assert.deepEqual(run.next_action.artifact_paths, outputs);
  run = await f.command("complete-review", "--result", "failed", "--findings", "Word 需完整复核");
  assert.equal(run.next_action.action, "repair");
  assert.equal((await pass(f)).next_action.action, "cleanup");
  await writeFile(outputs.detailed, "changed after review");
  assert.equal((await f.command("status")).next_action.action, "wait");
  await assert.rejects(f.command("cleanup"), /artifact|stale|changed/iu);
  assert.equal((await stat(f.workspace)).isDirectory(), true);
  for (const [mode, pathname] of Object.entries(outputs)) assert.equal(await readFile(pathname, "utf8"), mode === "detailed" ? "changed after review" : FILE_SUBSTITUTE);
});

test("brief-only generation reviews the transcript directly without producing detailed artifacts", async (t) => {
  const f = await fixture(t, { outputs: "brief" });
  assert.deepEqual(f.run.required_internal_outputs, ["brief"]);
  const source = await transcript(f);
  await pass(f);
  // The fixed phase sequence retains a kernel-only no-op for unrequested detailed content.
  let run = await f.command("begin", "--phase", "detailed");
  assert.equal(run.next_action.phase, "derived");
  run = await f.command("begin", "--phase", "derived");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief_draft"]);
  assert.equal(run.next_action.reference_paths.trusted_transcript, source.trusted_transcript);
  assert.equal(run.next_action.reference_paths.detailed_draft, undefined);
  const brief = run.next_action.artifact_paths.brief_draft;
  await writeFile(brief, "# 会议纪要\n\n开会。\n");
  const old = (await f.command("stage-attempt")).next_action.complete_review_command;
  run = await f.command("resume");
  assert.equal(run.next_action.action, "repair");
  await assert.rejects(executeCommand([...old, "--result", "passed"]), /review|validation/iu);
  await pass(f);
  // Even without detailed content, upstream edits must revoke dependent brief approval.
  await writeFile(source.trusted_transcript, "<!-- T0001 -->\n开会。\n\n");
  assert.equal((await f.command("status")).next_action.action, "wait");
  run = await f.command("resume", "--phase", "delivery");
  assert.equal(run.next_action.phase, "transcript");
  await pass(f);
  await f.command("begin", "--phase", "detailed");
  await f.command("begin", "--phase", "derived");
  await pass(f);
  // Explicit recovery at the skipped phase must not create an empty detailed review.
  run = await f.command("resume", "--phase", "detailed");
  assert.equal(run.next_action.action, "begin_phase");
  await f.command("begin", "--phase", "detailed");
  await f.command("begin", "--phase", "derived");
  await pass(f);
  run = await f.command("begin", "--phase", "delivery");
  assert.deepEqual(Object.keys(run.next_action.artifact_paths), ["brief"]);
  await writeFile(run.next_action.artifact_paths.brief, FILE_SUBSTITUTE);
  assert.equal((await pass(f)).next_action.action, "cleanup");
  const contents = await readdir(f.workspace);
  for (const filename of ["detailed.md", "frozen-body.md", "sectioned-body.md", "removed-noise.md"]) {
    assert.equal(contents.includes(filename), false, filename + " must not be produced");
  }
});

test("existing v6 brief runs retain their recorded detailed prerequisites", async (t) => {
  const f = await fixture(t, { outputs: "brief" });
  // Persist the exact prerequisite selection made by the previous v6 initializer.
  const manifestPath = path.join(f.workspace, "run-state.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.required_internal_outputs = ["detailed", "brief"];
  await writeFile(manifestPath, JSON.stringify(manifest));
  await transcript(f);
  await pass(f);
  await assert.rejects(f.command("begin", "--phase", "derived"), /detailed.*not complete/iu);
  const paths = await detailed(f);
  await pass(f);
  const run = await f.command("begin", "--phase", "derived");
  assert.equal(run.next_action.reference_paths.detailed_draft, paths.detailed_draft);
});

test("every output combination reviews prerequisites in order and delivers only selected files", async (t) => {
  const f = await fixture(t);
  for (const [outputs, selected, required] of [
    [undefined, ["detailed"], ["detailed"]],
    ["brief", ["brief"], ["brief"]],
    ["redacted", ["redacted"], ["detailed", "brief", "redacted"]],
    ["detailed,brief", ["detailed", "brief"], ["detailed", "brief"]],
    ["detailed,redacted", ["detailed", "redacted"], ["detailed", "brief", "redacted"]],
    ["brief,redacted", ["brief", "redacted"], ["detailed", "brief", "redacted"]],
    ["redacted,detailed,brief", ["detailed", "brief", "redacted"], ["detailed", "brief", "redacted"]],
  ]) {
    const current = await fixture(t, { outputs });
    assert.deepEqual(current.run.selected_outputs, selected);
    assert.deepEqual(current.run.required_internal_outputs, required);
    await transcript(current);
    await pass(current);
    let detailedPaths;
    if (required.includes("detailed")) {
      detailedPaths = await detailed(current);
      await assert.rejects(current.command("begin", "--phase", "derived"), /detailed.*not complete/iu);
      await pass(current);
    } else {
      await current.command("begin", "--phase", "detailed");
    }
    let run = await current.command("begin", "--phase", "derived");
    for (const mode of required.filter((mode) => mode !== "detailed")) {
      assert.equal(run.next_action.phase, "derived");
      assert.equal(run.next_action.action, "produce");
      assert.deepEqual(Object.keys(run.next_action.artifact_paths), [mode + "_draft"]);
      assert.equal(run.next_action.reference_paths.detailed_draft, detailedPaths?.detailed_draft);
      assert.ok(run.next_action.reference_paths.trusted_transcript);
      await assert.rejects(current.command("begin", "--phase", "delivery"), /derived.*not complete/iu);
      await writeFile(run.next_action.artifact_paths[mode + "_draft"], "# 会议纪要\n\n开会。\n");
      run = await pass(current);
    }
    assert.equal(run.next_action.phase, "delivery");
    run = await current.command("begin", "--phase", "delivery");
    assert.deepEqual(Object.keys(run.next_action.artifact_paths), selected);
    for (const pathname of Object.values(run.next_action.artifact_paths)) await writeFile(pathname, FILE_SUBSTITUTE);
    assert.equal((await pass(current)).next_action.action, "cleanup");
    assert.equal((await current.command("cleanup")).next_action.action, "done");
    assert.deepEqual((await readdir(current.root)).filter((name) => name.endsWith(".docx")).sort(),
      Object.values(run.next_action.artifact_paths).map((pathname) => path.basename(pathname)).sort());
  }
  for (const value of ["不要详细版，只要精简版", "详细版", "detailed brief", "detailed,detailed", "all"]) {
    await assert.rejects(executeCommand(["init", "--input", f.inputPath, "--workspace-root", f.root, "--outputs", value]), /output|canonical|invalid/iu);
  }
  await assert.rejects(executeCommand(["init", "--input", f.inputPath, "--detailed-ouput-dir", f.root]), /unknown option/iu);
});

test("approved brief changes block redacted staging and review completion", async (t) => {
  for (const checkpoint of ["produce", "validate"]) await t.test(checkpoint, async (t) => {
    const f = await fixture(t, { outputs: "redacted" });
    await transcript(f);
    await pass(f);
    await detailed(f);
    await pass(f);
    const brief = (await f.command("begin", "--phase", "derived")).next_action.artifact_paths.brief_draft;
    await writeFile(brief, "# 会议纪要\n\n开会。\n");
    const run = await pass(f);
    await writeFile(run.next_action.artifact_paths.redacted_draft, "# 会议纪要\n\n开会。\n");
    if (checkpoint === "validate") await f.command("stage-attempt");
    await writeFile(brief, "# 会议纪要\n\n改稿后不能沿用旧通过结论。\n");
    assert.equal((await f.command("status")).next_action.action, "wait");
    await assert.rejects(checkpoint === "produce" ? f.command("stage-attempt")
      : f.command("complete-review", "--result", "passed"), /approved.*stale/iu);
  });
});

test("delivery validator still rejects a noncanonical redacted filename", async (t) => {
  const f = await fixture(t);
  const pathname = path.join(f.root, "【会议纪要·脱敏版】任意标题.docx");
  await writeFile(pathname, FILE_SUBSTITUTE);
  const report = await validatorModule.validateAttemptArtifacts({
    run: { selected_outputs: ["redacted"], output_directories: { redacted: f.root }, source_stem: "meeting" },
    phase: "delivery", artifacts: { redacted: { path: pathname } },
  });
  assert.equal(report.passed, false);
  assert.match(report.errors.join(" "), /redacted filename|脱敏版.*会议纪要/iu);
});

test("CLI and modules expose direct review completion without receipt transport", async () => {
  assert.deepEqual(Object.keys(workflowModule), ["executeCommand"]);
  assert.deepEqual(Object.keys(validatorModule), ["validateAttemptArtifacts"]);
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../scripts/workflow.mjs", import.meta.url)), "--help"]);
  assert.match(stdout, /complete-review --workspace RUN --review TOKEN --result passed\|failed/u);
  assert.doesNotMatch(stdout, /--artifact|receipt/u);
  assert.equal(stderr, "");
});

test("CRLF content from Word tooling receives the same mechanical checks as LF", async (t) => {
  const f = await fixture(t, { input: "开会。\r\n" });
  await transcript(f, "<!-- T0001 -->\r\n开会。\r\n");
  await pass(f);
  await detailed(f, {
    frozen: "<!-- source:T0001 -->\r\n开会。\r\n",
    sectioned: "# 会议纪要\r\n\r\n<!-- source:T0001 -->\r\n开会。\r\n",
    draft: "# 会议纪要\r\n\r\n开会。\r\n",
  });
  assert.equal((await pass(f)).next_action.phase, "derived");
});

test("public commands complete detailed delivery after failed review and repair without receipts", async (t) => {
  const f = await fixture(t);
  const { inputPath, workspace, command } = f;
  const transcriptPaths = await transcript(f);
  let run = await command("stage-attempt");
  assert.equal(run.next_action.actor, "validator");
  run = await command("complete-review", "--result", "failed", "--findings", "必须保留原文句意");
  assert.equal(run.next_action.action, "repair");
  assert.equal(run.next_action.actor, "runner");
  await writeFile(transcriptPaths.trusted_transcript, "<!-- T0001 -->\n开会。\n\n");
  assert.equal((await command("stage-attempt")).next_action.actor, "validator");
  run = await command("complete-review", "--result", "passed");
  assert.equal(run.next_action.phase, "detailed");
  await detailed(f);
  run = await command("stage-attempt");
  for (const role of ["source_text", "trusted_transcript", "research_notes"]) {
    assert.equal(run.next_action.reference_paths[role], transcriptPaths[role]);
  }
  run = await command("complete-review", "--result", "passed");
  if (run.next_action.phase === "derived") run = await command("begin", "--phase", "derived");
  assert.equal(run.next_action.phase, "delivery");
  run = await command("begin", "--phase", "delivery");
  const outputPath = run.next_action.artifact_paths.detailed;
  // This is only a file-lifecycle substitute; real Word acceptance runs separately.
  await writeFile(outputPath, "file lifecycle substitute, not a Word document");
  assert.equal((await command("stage-attempt")).next_action.actor, "validator");
  run = await command("complete-review", "--result", "passed");
  assert.equal(run.next_action.action, "cleanup");
  assert.equal((await readdir(workspace)).some((name) => /receipt/iu.test(name)), false);
  assert.equal((await command("cleanup")).next_action.action, "done");
  await assert.rejects(stat(workspace), { code: "ENOENT" });
  assert.equal(await readFile(inputPath, "utf8"), "开会。");
  assert.equal(await readFile(outputPath, "utf8"), "file lifecycle substitute, not a Word document");
});
