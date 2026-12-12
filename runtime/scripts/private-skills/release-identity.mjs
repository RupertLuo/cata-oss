import { pathToFileURL } from "node:url";

const SKILL_TAG = /^skills-v(\d{4})\.(\d{2})\.(\d{2})\.(\d+)$/u;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;

function fail(message) {
  throw new Error(message);
}

function releaseDay(value) {
  const match = DAY.exec(value ?? "");
  if (!match) fail("release date must use YYYY-MM-DD");
  const [, year, month, day] = match;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    fail("release date is invalid");
  }
  return { value, tagPrefix: `skills-v${year}.${month}.${day}.` };
}

export function nextSkillReleaseIdentity(releases, date) {
  if (!Array.isArray(releases)) fail("release metadata must be an array");
  const day = releaseDay(date);
  let tagCounter = 0;
  let sequence = 0;

  for (const release of releases) {
    const tag = typeof release?.tag === "string" ? release.tag : "";
    const tagMatch = SKILL_TAG.exec(tag);
    if (!tagMatch) continue;

    if (tag.startsWith(day.tagPrefix)) {
      tagCounter = Math.max(tagCounter, Number(tagMatch[4]));
    }

    const value = release.releaseSequence;
    if (value === undefined || value === null) {
      continue;
    }
    if (!Number.isSafeInteger(value) || value < 1) {
      fail(`Skill Release ${tag} must declare a positive integer release sequence`);
    }
    sequence = Math.max(sequence, value);
  }

  return {
    tag: `${day.tagPrefix}${tagCounter + 1}`,
    releaseSequence: sequence + 1,
  };
}

// pathToFileURL, not a raw pathname compare: on Windows argv[1] is `D:\pathile.mjs`
// while the URL pathname is `/D:/path/file.mjs`, so the two can never match and the CLI
// branch silently never ran — the publish script then read `.tag` off an empty stdout.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dateIndex = process.argv.indexOf("--date");
  const date = dateIndex >= 0 ? process.argv[dateIndex + 1] : undefined;
  const input = await new Promise((resolve, reject) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", reject);
  });
  let releases;
  try {
    releases = JSON.parse(input);
  } catch {
    fail("release metadata input is not valid JSON");
  }
  process.stdout.write(`${JSON.stringify(nextSkillReleaseIdentity(releases, date))}\n`);
}
