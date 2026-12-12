import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const RUNTIME_NOTARIZATION_POLL_INTERVAL_MS = 30_000;
const RUNTIME_NOTARIZATION_TIMEOUT_MS = 45 * 60_000;
const RUNTIME_NOTARIZATION_PENDING = new Set(["In Progress"]);
const RUNTIME_NOTARIZATION_REJECTED = new Set(["Invalid", "Rejected"]);

export async function submitMacArtifactNotarization(
  {
    artifactPath,
    credentials,
  },
  run = runTool,
) {
  const result = parseNotarizationResult((await run("/usr/bin/xcrun", [
    "notarytool",
    "submit",
    artifactPath,
    ...notaryCredentialArgs(credentials),
    "--output-format",
    "json",
  ])).stdout, artifactPath);
  // `notarytool submit` is asynchronous unless `--wait` is supplied. Apple's
  // successful no-wait JSON contains an id and path, but no status; the first
  // authoritative status arrives from a later `notarytool info` query.
  if (result.id && result.status == null) result.status = "In Progress";
  return requireKnownNotarization(result, artifactPath);
}

export async function queryMacArtifactNotarization(
  {
    artifactPath,
    submissionId,
    credentials,
  },
  run = runTool,
) {
  if (typeof submissionId !== "string" || submissionId.length === 0) {
    throw new Error(`Apple notarization submission ID is required for ${artifactPath}.`);
  }
  const result = parseNotarizationResult((await run("/usr/bin/xcrun", [
    "notarytool",
    "info",
    submissionId,
    ...notaryCredentialArgs(credentials),
    "--output-format",
    "json",
  ])).stdout, artifactPath);
  if (result.id !== submissionId) {
    throw new Error(
      `Apple returned a mismatched notarization submission for ${artifactPath} `
      + `(expected ${submissionId}, received ${result.id || "missing"}).`,
    );
  }
  return requireKnownNotarization(result, artifactPath);
}

export async function verifyMacDeveloperIdArtifact(
  {
    artifactPath,
    expectedTeamId,
    requireHardenedRuntime = false,
  },
  run = runTool,
) {
  await run("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    "--verbose=2",
    artifactPath,
  ]);
  const details = await run("/usr/bin/codesign", ["-d", "--verbose=4", artifactPath]);
  const output = `${details.stdout || ""}${details.stderr || ""}`;
  if (!output.includes("Authority=Developer ID Application:")) {
    throw new Error(`Artifact is not Developer ID signed: ${artifactPath}.`);
  }
  if (!output.includes("Timestamp=")) {
    throw new Error(`Developer ID artifact is missing a secure timestamp: ${artifactPath}.`);
  }
  if (expectedTeamId && !output.includes(`TeamIdentifier=${expectedTeamId}`)) {
    throw new Error(`Artifact was not signed by Apple Team ${expectedTeamId}: ${artifactPath}.`);
  }
  if (requireHardenedRuntime && !/flags=0x[0-9a-f]*10000\(runtime\)/iu.test(output)) {
    throw new Error(`Artifact is missing hardened runtime: ${artifactPath}.`);
  }
}

export async function finalizeAcceptedMacArtifacts(
  {
    appPath,
    dmgPath,
  },
  run = runTool,
  {
    sleep = delay,
    stapleAttempts = 40,
    stapleRetryDelayMs = 15_000,
  } = {},
) {
  await stapleWithTicketRetry(run, appPath, {
    sleep,
    attempts: stapleAttempts,
    retryDelayMs: stapleRetryDelayMs,
  });
  await stapleWithTicketRetry(run, dmgPath, {
    sleep,
    attempts: stapleAttempts,
    retryDelayMs: stapleRetryDelayMs,
  });
  await run("/usr/bin/xcrun", ["stapler", "validate", appPath]);
  await run("/usr/bin/xcrun", ["stapler", "validate", dmgPath]);
  await run("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    "--verbose=2",
    appPath,
  ]);
  await run("/usr/sbin/spctl", [
    "--assess",
    "--type",
    "execute",
    "--verbose=4",
    appPath,
  ]);
  // `--type open --context context:primary-signature` is what Apple documents for a disk image.
  // `--type install` assesses installer packages; a .dmg is not one, so it was answering a
  // question about this artifact that Gatekeeper never asks when someone opens it.
  await run("/usr/sbin/spctl", [
    "--assess",
    "--type",
    "open",
    "--context",
    "context:primary-signature",
    "--verbose=4",
    dmgPath,
  ]);
}

export async function notarizeAndVerifyMacArtifacts(
  {
    appPath,
    dmgPath,
    credentials,
  },
  run = runTool,
  {
    sleep = delay,
    stapleAttempts = 40,
    stapleRetryDelayMs = 15_000,
  } = {},
) {
  const credentialArgs = notaryCredentialArgs(credentials);
  const submission = await run("/usr/bin/xcrun", [
    "notarytool",
    "submit",
    dmgPath,
    ...credentialArgs,
    "--wait",
    "--output-format",
    "json",
  ]);
  requireAcceptedNotarization(submission.stdout, dmgPath);
  await finalizeAcceptedMacArtifacts({ appPath, dmgPath }, run, {
    sleep,
    stapleAttempts,
    stapleRetryDelayMs,
  });
  return submission;
}

export async function notarizeMacArchive(
  {
    archivePath,
    credentials,
  },
  run = runTool,
  {
    sleep = delay,
    now = Date.now,
    pollIntervalMs = RUNTIME_NOTARIZATION_POLL_INTERVAL_MS,
    timeoutMs = RUNTIME_NOTARIZATION_TIMEOUT_MS,
    log = console.log,
  } = {},
) {
  const credentialArgs = notaryCredentialArgs(credentials);
  const submitted = parseNotarizationResult((await run("/usr/bin/xcrun", [
    "notarytool",
    "submit",
    archivePath,
    ...credentialArgs,
    "--output-format",
    "json",
  ])).stdout, archivePath);
  if (typeof submitted.id !== "string" || submitted.id.length === 0) {
    throw new Error(`Apple notarization response is missing submission ID for ${archivePath}.`);
  }

  const startedAt = now();
  for (;;) {
    let infoResponse;
    try {
      infoResponse = await run("/usr/bin/xcrun", [
        "notarytool",
        "info",
        submitted.id,
        ...credentialArgs,
        "--output-format",
        "json",
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message} while querying ${archivePath} (submission ${submitted.id}).`,
        { cause: error },
      );
    }
    const info = parseNotarizationResult(infoResponse.stdout, archivePath);
    if (info.id !== submitted.id) {
      throw new Error(`Apple returned a mismatched notarization submission for ${archivePath}.`);
    }
    const elapsedMs = Math.max(0, now() - startedAt);
    log(
      `Apple Runtime notarization ${submitted.id}: ${info.status || "missing"} `
      + `after ${Math.floor(elapsedMs / 1_000)}s.`,
    );
    if (info.status === "Accepted") return { id: submitted.id, status: "Accepted" };
    if (RUNTIME_NOTARIZATION_REJECTED.has(info.status)) {
      throw new Error(
        `Artifact notarization status ${info.status} for ${archivePath} `
        + `(submission ${submitted.id}).`,
      );
    }
    if (!RUNTIME_NOTARIZATION_PENDING.has(info.status)) {
      throw new Error(
        `Apple returned unknown notarization status ${info.status || "missing"} `
        + `for ${archivePath} (submission ${submitted.id}).`,
      );
    }
    if (elapsedMs >= timeoutMs) {
      throw new Error(
        `Apple Runtime notarization timed out after ${Math.floor(timeoutMs / 1_000)} seconds `
        + `for ${archivePath} (submission ${submitted.id}).`,
      );
    }
    await sleep(Math.min(pollIntervalMs, timeoutMs - elapsedMs));
  }
}

function requireAcceptedNotarization(output, artifactPath) {
  const result = parseNotarizationResult(output, artifactPath);
  if (result?.status !== "Accepted") {
    const submission = typeof result?.id === "string" ? ` (submission ${result.id})` : "";
    throw new Error(
      `Artifact notarization status ${result?.status || "unknown"} for ${artifactPath}${submission}.`,
    );
  }
  return result;
}

function requireKnownNotarization(result, artifactPath) {
  if (typeof result?.id !== "string" || result.id.length === 0) {
    throw new Error(`Apple notarization response is missing submission ID for ${artifactPath}.`);
  }
  if (result.status === "Accepted" || RUNTIME_NOTARIZATION_PENDING.has(result.status)) {
    return { id: result.id, status: result.status };
  }
  if (RUNTIME_NOTARIZATION_REJECTED.has(result.status)) {
    throw new Error(
      `Artifact notarization status ${result.status} for ${artifactPath} `
      + `(submission ${result.id}).`,
    );
  }
  throw new Error(
    `Apple returned unknown notarization status ${result.status || "missing"} `
    + `for ${artifactPath} (submission ${result.id}).`,
  );
}

function parseNotarizationResult(output, artifactPath) {
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    throw new Error(`Apple returned an invalid notarization response for ${artifactPath}.`);
  }
  return result;
}

async function stapleWithTicketRetry(run, dmgPath, {
  sleep,
  attempts,
  retryDelayMs,
}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await run("/usr/bin/xcrun", ["stapler", "staple", dmgPath]);
    } catch (error) {
      if (!isTicketPropagationDelay(error) || attempt === attempts) throw error;
      console.warn(
        `Apple notarization ticket is not visible yet; retrying staple `
        + `in ${retryDelayMs / 1_000}s (${attempt}/${attempts}).`,
      );
      await sleep(retryDelayMs);
    }
  }
  throw new Error("unreachable");
}

function isTicketPropagationDelay(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /Record not found|Could not find base64 encoded ticket/iu.test(message);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function notarizationCredentials(environment = process.env) {
  if (
    environment.APPLE_API_KEY
    || environment.APPLE_API_KEY_ID
    || environment.APPLE_API_ISSUER
  ) {
    const apiKey = required(environment, "APPLE_API_KEY");
    const apiKeyId = required(environment, "APPLE_API_KEY_ID");
    const apiIssuer = required(environment, "APPLE_API_ISSUER");
    return { apiKey, apiKeyId, apiIssuer };
  }
  const keychainProfile = required(environment, "APPLE_KEYCHAIN_PROFILE");
  return {
    keychainProfile,
    keychain: environment.APPLE_KEYCHAIN?.trim() || undefined,
  };
}

function notaryCredentialArgs(credentials = {}) {
  if (credentials.apiKey || credentials.apiKeyId || credentials.apiIssuer) {
    if (!credentials.apiKey || !credentials.apiKeyId || !credentials.apiIssuer) {
      throw new Error("Apple API key notarization credentials are incomplete.");
    }
    return [
      "--key", credentials.apiKey,
      "--key-id", credentials.apiKeyId,
      "--issuer", credentials.apiIssuer,
    ];
  }
  if (!credentials.keychainProfile) {
    throw new Error("APPLE_KEYCHAIN_PROFILE is required for keychain notarization.");
  }
  const args = ["--keychain-profile", credentials.keychainProfile];
  if (credentials.keychain) args.push("--keychain", credentials.keychain);
  return args;
}

function required(environment, name) {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required for macOS notarization.`);
  return value;
}

async function runTool(command, args) {
  try {
    const result = await execFileAsync(command, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      stdout: result.stdout || "",
      stderr: result.stderr || "",
    };
  } catch (error) {
    const detail = `${error.stdout || ""}${error.stderr || ""}`.trim();
    throw new Error(
      `${path.basename(command)} failed for ${args.at(-1)}${detail ? `: ${detail}` : ""}`,
    );
  }
}
