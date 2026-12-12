#!/usr/bin/env node

import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const taskFileNames = ["task_plan.md", "findings.md", "progress.md"];
const allowedStatuses = new Set(["pending", "in_progress", "complete"]);
const taskIdPattern = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*(?:-\d+)?$/;
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const templateDirectory = path.resolve(scriptDirectory, "..", "templates");

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
}

function usage() {
  return `Usage:
  node pwf.mjs create --workspace <path> --name <task name>
  node pwf.mjs list --workspace <path>
  node pwf.mjs check --workspace <path> --task <task-id>
`;
}

function parseArguments(argv) {
  const [command, ...tokens] = argv;
  const options = {};

  if (!["create", "list", "check"].includes(command)) {
    throw new Error(usage().trimEnd());
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith("--")) {
      throw new Error(`unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    if (!["workspace", "name", "task"].includes(key)) {
      throw new Error(`unknown option: ${token}`);
    }
    const value = tokens[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${token} requires a value`);
    }
    if (options[key] !== undefined) {
      throw new Error(`${token} may only be provided once`);
    }
    options[key] = value;
    index += 1;
  }

  if (!options.workspace) {
    throw new Error("--workspace is required");
  }
  if (command === "create" && !options.name?.trim()) {
    throw new Error("--name is required for create");
  }
  if (command === "check" && !options.task) {
    throw new Error("--task is required for check");
  }
  if (command !== "create" && options.name !== undefined) {
    throw new Error("--name is only valid with create");
  }
  if (command !== "check" && options.task !== undefined) {
    throw new Error("--task is only valid with check");
  }

  return { command, options };
}

function formatLocalDate(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function slugify(name) {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "untitled";
}

function normalizeTaskName(name) {
  const normalized = name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) {
    throw new Error("--name must contain visible characters");
  }
  return normalized;
}

async function resolveWorkspace(input) {
  const workspace = await realpath(path.resolve(input));
  const info = await stat(workspace);
  if (!info.isDirectory()) {
    throw new Error(`workspace is not a directory: ${input}`);
  }
  return workspace;
}

async function verifyPlanningDirectory(workspace, planningDirectory) {
  const info = await lstat(planningDirectory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("planning must be a real directory inside the workspace");
  }
  const planningReal = await realpath(planningDirectory);
  if (path.dirname(planningReal) !== workspace) {
    throw new Error("planning resolves outside the workspace");
  }
}

async function loadTemplates() {
  const entries = await Promise.all(
    taskFileNames.map(async (name) => [
      name,
      await readFile(path.join(templateDirectory, name), "utf8"),
    ]),
  );
  return Object.fromEntries(entries);
}

function render(template, values) {
  const replacements = {
    TASK_ID: values.taskId,
    TASK_NAME: values.taskName,
    DATE: values.date,
  };
  return template.replace(
    /\{\{(TASK_ID|TASK_NAME|DATE)\}\}/g,
    (_match, key) => replacements[key],
  );
}

async function createTask(workspace, name) {
  const planningDirectory = path.join(workspace, "planning");
  try {
    await mkdir(planningDirectory);
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }
  }
  await verifyPlanningDirectory(workspace, planningDirectory);
  const templates = await loadTemplates();
  const date = formatLocalDate();
  const taskName = normalizeTaskName(name);
  const baseId = `${date}-${slugify(taskName)}`;

  for (let suffix = 1; ; suffix += 1) {
    const taskId = suffix === 1 ? baseId : `${baseId}-${suffix}`;
    const taskDirectory = path.join(planningDirectory, taskId);

    try {
      await mkdir(taskDirectory);
    } catch (error) {
      if (error?.code === "EEXIST") {
        continue;
      }
      throw error;
    }

    try {
      for (const fileName of taskFileNames) {
        await writeFile(
          path.join(taskDirectory, fileName),
          render(templates[fileName], {
            taskId,
            taskName,
            date,
          }),
          { encoding: "utf8", flag: "wx" },
        );
      }
    } catch (error) {
      await rm(taskDirectory, { recursive: true, force: true });
      throw error;
    }

    process.stdout.write(`Created task: ${taskId}\nPath: ${taskDirectory}\n`);
    return;
  }
}

function parseTaskName(taskPlan) {
  return taskPlan.match(/^# Task Plan: (.+)$/m)?.[1]?.trim() || "(unnamed)";
}

function parsePhaseStatuses(taskPlan) {
  const lines = taskPlan.split(/\r?\n/);
  const phases = [];
  let current = null;

  for (const line of lines) {
    if (/^### Phase(?:\s|$)/.test(line)) {
      current = { heading: line.slice(4).trim(), statuses: [] };
      phases.push(current);
      continue;
    }
    const match = line.match(/^\s*-\s+\*\*Status:\*\*\s*(\S+)\s*$/);
    if (match && current) {
      current.statuses.push(match[1]);
    }
  }

  return phases;
}

function summarizeStatus(taskPlan) {
  const phases = parsePhaseStatuses(taskPlan);
  const statuses = phases.flatMap((phase) => phase.statuses);
  if (phases.length > 0 && statuses.length === phases.length && statuses.every((value) => value === "complete")) {
    return "complete";
  }
  if (statuses.includes("in_progress")) {
    return "in_progress";
  }
  return "pending";
}

async function listTasks(workspace) {
  const planningDirectory = path.join(workspace, "planning");
  try {
    await verifyPlanningDirectory(workspace, planningDirectory);
  } catch (error) {
    if (error?.code === "ENOENT") {
      process.stdout.write("No tasks found.\n");
      return;
    }
    throw error;
  }
  let entries;
  try {
    entries = await readdir(planningDirectory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      process.stdout.write("No tasks found.\n");
      return;
    }
    throw error;
  }

  const rows = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || !taskIdPattern.test(entry.name)) {
      continue;
    }
    const planPath = path.join(planningDirectory, entry.name, "task_plan.md");
    try {
      const taskPlan = await readFile(planPath, "utf8");
      rows.push(`${entry.name}\t${summarizeStatus(taskPlan)}\t${parseTaskName(taskPlan)}`);
    } catch {
      rows.push(`${entry.name}\tinvalid\t(unreadable task plan)`);
    }
  }

  process.stdout.write(rows.length > 0 ? `${rows.join("\n")}\n` : "No tasks found.\n");
}

function taskIdFromFile(content) {
  return content.match(/^\*\*Task ID:\*\*\s*(\S+)\s*$/m)?.[1];
}

function nextStepFromPlan(taskPlan) {
  return taskPlan.match(/^## Next Step\s*\n+([\s\S]*?)(?=^##\s|\s*$)/m)?.[1]?.trim();
}

async function safeTaskFiles(workspace, taskId) {
  if (!taskIdPattern.test(taskId)) {
    throw new Error(`invalid task ID: ${taskId}`);
  }

  const planningDirectory = path.join(workspace, "planning");
  const taskDirectory = path.join(planningDirectory, taskId);
  await verifyPlanningDirectory(workspace, planningDirectory);
  const taskInfo = await lstat(taskDirectory);
  if (taskInfo.isSymbolicLink() || !taskInfo.isDirectory()) {
    throw new Error(`task is a symlink or is not a directory: ${taskId}`);
  }

  const planningReal = await realpath(planningDirectory);
  const taskReal = await realpath(taskDirectory);
  if (path.dirname(taskReal) !== planningReal) {
    throw new Error(`task resolves outside the planning directory: ${taskId}`);
  }

  const contents = {};
  for (const fileName of taskFileNames) {
    const filePath = path.join(taskDirectory, fileName);
    let info;
    try {
      info = await lstat(filePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error(`missing required file: ${fileName}`);
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`${fileName} must be a regular file inside the task directory`);
    }
    contents[fileName] = await readFile(filePath, "utf8");
  }
  return contents;
}

async function checkTask(workspace, taskId) {
  const files = await safeTaskFiles(workspace, taskId);
  const errors = [];

  for (const fileName of taskFileNames) {
    const fileTaskId = taskIdFromFile(files[fileName]);
    if (fileTaskId !== taskId) {
      errors.push(`${fileName} Task ID must equal ${taskId}`);
    }
  }

  const plan = files["task_plan.md"];
  const phases = parsePhaseStatuses(plan);
  if (phases.length === 0) {
    errors.push("task_plan.md must contain at least one Phase");
  }

  for (const phase of phases) {
    if (phase.statuses.length !== 1) {
      errors.push(`${phase.heading} must contain exactly one Status`);
      continue;
    }
    if (!allowedStatuses.has(phase.statuses[0])) {
      errors.push(`${phase.heading} has invalid status: ${phase.statuses[0]}`);
    }
  }

  const statuses = phases.flatMap((phase) => phase.statuses);
  const allComplete =
    phases.length > 0 &&
    statuses.length === phases.length &&
    statuses.every((status) => status === "complete");
  const inProgress = statuses.filter((status) => status === "in_progress").length;
  if ((!allComplete && inProgress !== 1) || (allComplete && inProgress !== 0)) {
    errors.push(
      allComplete
        ? "a completed task cannot have an in_progress phase"
        : "an unfinished task must have exactly one in_progress phase",
    );
  }

  const nextStep = nextStepFromPlan(plan);
  if (allComplete && nextStep !== "None — task complete.") {
    errors.push('a completed task must set Next Step to "None — task complete."');
  } else if (!allComplete && nextStep === "None — task complete.") {
    errors.push("an unfinished task must have a concrete Next Step");
  } else if (!nextStep || /^\[.*\]$/.test(nextStep)) {
    errors.push("task_plan.md Next Step must contain a concrete action");
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  const completeCount = statuses.filter((status) => status === "complete").length;
  process.stdout.write(
    `Task ${taskId} is valid (${completeCount}/${phases.length} phases complete).\n`,
  );
}

async function main() {
  const { command, options } = parseArguments(process.argv.slice(2));
  const workspace = await resolveWorkspace(options.workspace);

  if (command === "create") {
    await createTask(workspace, options.name);
  } else if (command === "list") {
    await listTasks(workspace);
  } else {
    await checkTask(workspace, options.task);
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
