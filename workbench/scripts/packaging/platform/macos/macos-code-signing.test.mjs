import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  signMacAdHocTree,
  signMacExecutable,
  signMacOwnedTree,
  verifyMacDeveloperIdTree,
} from "./macos-code-signing.mjs";
import {
  notarizeMacArchive,
  notarizeAndVerifyMacArtifacts,
} from "./macos-notarization.mjs";
import * as macosNotarization from "./macos-notarization.mjs";

const IDENTITY = "Developer ID Application: Example Company (ABCDEFGHIJ)";
const TEAM_ID = "ABCDEFGHIJ";

test("signs an executable with a timestamped hardened Developer ID signature", async () => {
  const calls = [];
  await signMacExecutable("/tmp/tool", {
    identity: IDENTITY,
    teamId: TEAM_ID,
  }, async (command, args) => {
    calls.push([command, args]);
    if (args[0] === "-d") {
      return signatureDetails(TEAM_ID, { hardened: true });
    }
    return { stdout: "", stderr: "" };
  });

  assert.deepEqual(calls[0], [
    "/usr/bin/codesign",
    [
      "--force",
      "--options", "runtime",
      "--timestamp",
      "--sign", IDENTITY,
      "/tmp/tool",
    ],
  ]);
});

test("retries signing when Apple's timestamp service is temporarily unavailable", async () => {
  const waits = [];
  let signAttempts = 0;
  await signMacExecutable("/tmp/tool", {
    identity: IDENTITY,
    teamId: TEAM_ID,
  }, async (_command, args) => {
    if (args[0] === "--force" && signAttempts++ < 2) {
      throw new Error("codesign failed: The timestamp service is not available.");
    }
    if (args[0] === "-d") return signatureDetails(TEAM_ID, { hardened: true });
    return { stdout: "", stderr: "" };
  }, {
    sleep: async (milliseconds) => waits.push(milliseconds),
  });

  assert.equal(signAttempts, 3);
  assert.deepEqual(waits, [15_000, 15_000]);
});

test("rejects an owned Mach-O that lacks hardened runtime", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-macos-signing-"));
  try {
    await mkdir(path.join(root, "bin"));
    await writeFile(path.join(root, "bin", "catalyst-core-service"), "fixture");
    await assert.rejects(
      verifyMacDeveloperIdTree(root, {
        expectedTeamId: TEAM_ID,
        ownedRelativePrefixes: ["bin"],
      }, async (_command, args) => {
        if (args[0] === "-b") return { stdout: "Mach-O 64-bit executable arm64\n", stderr: "" };
        if (args[0] === "-d") return signatureDetails(TEAM_ID, { hardened: false });
        return { stdout: "", stderr: "" };
      }),
      /hardened runtime/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("signs only the unsigned owned Mach-O files, leaving vendor-signed payloads alone", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-macos-owned-"));
  try {
    await mkdir(path.join(root, "bin"));
    await mkdir(path.join(root, "funasr"));
    await mkdir(path.join(root, "runtime"));
    // Already correct, so it must not be signed twice — the caller signs this one itself.
    await writeFile(path.join(root, "bin", "catalyst-core-service"), "fixture");
    await writeFile(path.join(root, "bin", "catalyst-app-server"), "fixture");
    await writeFile(path.join(root, "funasr", "libfunasr.dylib"), "fixture");
    await writeFile(path.join(root, "bin", "notes.txt"), "fixture");
    // Outside every owned prefix: node ships Developer ID signed by its own vendor and re-signing
    // it with our identity would be wrong.
    await writeFile(path.join(root, "runtime", "node"), "fixture");

    const signedPaths = [];
    const signed = await signMacOwnedTree(root, {
      identity: IDENTITY,
      teamId: TEAM_ID,
      ownedRelativePrefixes: ["bin", "funasr"],
    }, async (command, args) => {
      const file = args.at(-1);
      if (args[0] === "-b") {
        return {
          stdout: file.endsWith("notes.txt") ? "ASCII text\n" : "Mach-O 64-bit executable arm64\n",
          stderr: "",
        };
      }
      if (args[0] === "--force") {
        signedPaths.push(file);
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "-d") {
        const good = file.endsWith("catalyst-core-service") || signedPaths.includes(file);
        return signatureDetails(TEAM_ID, { hardened: good });
      }
      return { stdout: "", stderr: "" };
    });

    assert.deepEqual(signed, ["bin/catalyst-app-server", "funasr/libfunasr.dylib"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ad-hoc signs invalid vendored Mach-O bottom-up while preserving entitlements", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-macos-adhoc-"));
  try {
    const parent = path.join(root, "runtime", "pandoc", "pandoc");
    const nested = path.join(root, "runtime", "python", "lib", "native.dylib");
    const valid = path.join(root, "bin", "catalyst-core-service");
    const unrelated = path.join(root, "notes", "tool");
    for (const file of [parent, nested, valid, unrelated]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "fixture");
    }
    const signed = [];
    const calls = [];
    const result = await signMacAdHocTree(root, {}, async (command, args) => {
      calls.push([command, args]);
      const file = args.at(-1);
      if (command === "/usr/bin/file") {
        return { stdout: file === unrelated ? "ASCII text\n" : "Mach-O 64-bit arm64\n", stderr: "" };
      }
      if (args[0] === "--verify") {
        if (file === valid || signed.includes(file)) return { stdout: "", stderr: "" };
        throw new Error("invalid signature");
      }
      if (args[0] === "--force") {
        signed.push(file);
        return { stdout: "", stderr: "" };
      }
      throw new Error("unexpected signing call");
    }, { concurrency: 1 });

    assert.deepEqual(result, [
      "runtime/pandoc/pandoc",
      "runtime/python/lib/native.dylib",
    ]);
    assert.ok(signed.indexOf(nested) < signed.indexOf(parent));
    for (const file of signed) {
      assert.deepEqual(calls.find(([, args]) => args[0] === "--force" && args.at(-1) === file), [
        "/usr/bin/codesign",
        [
          "--force", "--options", "runtime", "--preserve-metadata=entitlements",
          "--sign", "-", file,
        ],
      ]);
    }
    assert.equal(signed.includes(valid), false);
    assert.equal(signed.includes(unrelated), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("serializes ad-hoc codesign calls even when discovery is concurrent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-macos-adhoc-serial-"));
  try {
    const files = [
      path.join(root, "runtime", "python", "bin", "python3"),
      path.join(root, "runtime", "pandoc", "pandoc"),
    ];
    for (const file of files) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "fixture");
    }

    const signed = new Set();
    let activeSigners = 0;
    let maximumActiveSigners = 0;
    const result = await signMacAdHocTree(root, {}, async (command, args) => {
      const file = args.at(-1);
      if (command === "/usr/bin/file") {
        return { stdout: "Mach-O 64-bit executable arm64\n", stderr: "" };
      }
      if (args[0] === "--verify") {
        if (signed.has(file)) return { stdout: "", stderr: "" };
        throw new Error("invalid signature");
      }
      if (args[0] === "--force") {
        activeSigners += 1;
        maximumActiveSigners = Math.max(maximumActiveSigners, activeSigners);
        await new Promise((resolve) => setTimeout(resolve, 10));
        signed.add(file);
        activeSigners -= 1;
        return { stdout: "", stderr: "" };
      }
      throw new Error("unexpected signing call");
    }, { concurrency: 3 });

    assert.equal(maximumActiveSigners, 1);
    assert.deepEqual(result, [
      "runtime/pandoc/pandoc",
      "runtime/python/bin/python3",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("notarizes the final DMG and validates stapled app and disk image tickets", async () => {
  const calls = [];
  await notarizeAndVerifyMacArtifacts({
    appPath: "/tmp/Cata.app",
    dmgPath: "/tmp/Catalyst-Preview.dmg",
    credentials: {
      keychainProfile: "catalyst-notary",
    },
  }, async (command, args) => {
    calls.push([command, args]);
    if (args[0] === "notarytool") {
      return { stdout: JSON.stringify({ id: "submission-id", status: "Accepted" }), stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });

  assert.deepEqual(calls, [
    ["/usr/bin/xcrun", [
      "notarytool", "submit", "/tmp/Catalyst-Preview.dmg",
      "--keychain-profile", "catalyst-notary",
      "--wait", "--output-format", "json",
    ]],
    ["/usr/bin/xcrun", ["stapler", "staple", "/tmp/Cata.app"]],
    ["/usr/bin/xcrun", ["stapler", "staple", "/tmp/Catalyst-Preview.dmg"]],
    ["/usr/bin/xcrun", ["stapler", "validate", "/tmp/Cata.app"]],
    ["/usr/bin/xcrun", ["stapler", "validate", "/tmp/Catalyst-Preview.dmg"]],
    ["/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", "/tmp/Cata.app"]],
    ["/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", "/tmp/Cata.app"]],
    ["/usr/sbin/spctl", [
      "--assess", "--type", "open", "--context", "context:primary-signature",
      "--verbose=4", "/tmp/Catalyst-Preview.dmg",
    ]],
  ]);
});

test("submits a Desktop DMG without waiting for Apple", async () => {
  const calls = [];
  const result = await macosNotarization.submitMacArtifactNotarization({
    artifactPath: "/tmp/Catalyst-Preview.dmg",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (command, args) => {
    calls.push([command, args]);
    return {
      stdout: JSON.stringify({
        id: "desktop-submission",
        path: "/tmp/Catalyst-Preview.dmg",
        message: "Successfully uploaded file",
      }),
      stderr: "",
    };
  });

  assert.deepEqual(result, { id: "desktop-submission", status: "In Progress" });
  assert.deepEqual(calls, [["/usr/bin/xcrun", [
    "notarytool", "submit", "/tmp/Catalyst-Preview.dmg",
    "--keychain-profile", "catalyst-notary", "--output-format", "json",
  ]]]);
});

test("queries exactly one matching Desktop notarization submission", async () => {
  const calls = [];
  const result = await macosNotarization.queryMacArtifactNotarization({
    artifactPath: "/tmp/Catalyst-Preview.dmg",
    submissionId: "desktop-submission",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (command, args) => {
    calls.push([command, args]);
    return {
      stdout: JSON.stringify({ id: "desktop-submission", status: "Accepted" }),
      stderr: "",
    };
  });
  assert.deepEqual(result, { id: "desktop-submission", status: "Accepted" });
  assert.deepEqual(calls, [["/usr/bin/xcrun", [
    "notarytool", "info", "desktop-submission",
    "--keychain-profile", "catalyst-notary", "--output-format", "json",
  ]]]);

  await assert.rejects(macosNotarization.queryMacArtifactNotarization({
    artifactPath: "/tmp/Catalyst-Preview.dmg",
    submissionId: "desktop-submission",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async () => ({
    stdout: JSON.stringify({ id: "different-submission", status: "Accepted" }),
    stderr: "",
  })), /mismatched.*desktop-submission/su);
});

test("requires a timestamped Developer ID artifact from the expected team", async () => {
  const calls = [];
  await macosNotarization.verifyMacDeveloperIdArtifact({
    artifactPath: "/tmp/Cata.app",
    expectedTeamId: TEAM_ID,
    requireHardenedRuntime: true,
  }, async (command, args) => {
    calls.push([command, args]);
    return args[0] === "-d"
      ? signatureDetails(TEAM_ID, { hardened: true })
      : { stdout: "", stderr: "" };
  });
  assert.deepEqual(calls, [
    ["/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", "/tmp/Cata.app"]],
    ["/usr/bin/codesign", ["-d", "--verbose=4", "/tmp/Cata.app"]],
  ]);

  await assert.rejects(macosNotarization.verifyMacDeveloperIdArtifact({
    artifactPath: "/tmp/Cata.app",
    expectedTeamId: TEAM_ID,
    requireHardenedRuntime: true,
  }, async (_command, args) => (args[0] === "-d" ? {
    stdout: "",
    stderr: "Signature=adhoc\nTeamIdentifier=not set\nflags=0x10002(adhoc,runtime)\n",
  } : { stdout: "", stderr: "" })), /not Developer ID signed/u);
});

test("finalizes an accepted Desktop DMG without submitting it again", async () => {
  const calls = [];
  await macosNotarization.finalizeAcceptedMacArtifacts({
    appPath: "/tmp/Cata.app",
    dmgPath: "/tmp/Catalyst-Preview.dmg",
  }, async (command, args) => {
    calls.push([command, args]);
    return { stdout: "", stderr: "" };
  });

  assert.deepEqual(calls, [
    ["/usr/bin/xcrun", ["stapler", "staple", "/tmp/Cata.app"]],
    ["/usr/bin/xcrun", ["stapler", "staple", "/tmp/Catalyst-Preview.dmg"]],
    ["/usr/bin/xcrun", ["stapler", "validate", "/tmp/Cata.app"]],
    ["/usr/bin/xcrun", ["stapler", "validate", "/tmp/Catalyst-Preview.dmg"]],
    ["/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", "/tmp/Cata.app"]],
    ["/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", "/tmp/Cata.app"]],
    ["/usr/sbin/spctl", [
      "--assess", "--type", "open", "--context", "context:primary-signature",
      "--verbose=4", "/tmp/Catalyst-Preview.dmg",
    ]],
  ]);
  assert.equal(calls.some(([, args]) => args[0] === "notarytool"), false);
});

test("polls a Runtime component submission until Apple accepts it", async () => {
  const calls = [];
  const waits = [];
  const messages = [];
  let currentTime = 0;
  let infoCalls = 0;
  const evidence = await notarizeMacArchive({
    archivePath: "/tmp/python-content-id.zip",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (command, args) => {
    calls.push([command, args]);
    if (args[1] === "submit") {
      return {
        stdout: JSON.stringify({ id: "runtime-submission", status: "In Progress" }),
        stderr: "",
      };
    }
    infoCalls += 1;
    return {
      stdout: JSON.stringify({
        id: "runtime-submission",
        status: infoCalls === 1 ? "In Progress" : "Accepted",
      }),
      stderr: "",
    };
  }, {
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      currentTime += milliseconds;
    },
    now: () => currentTime,
    pollIntervalMs: 30_000,
    timeoutMs: 90_000,
    log: (message) => messages.push(message),
  });
  assert.deepEqual(evidence, { id: "runtime-submission", status: "Accepted" });
  assert.deepEqual(waits, [30_000]);
  assert.match(messages.join("\n"), /runtime-submission.*In Progress.*Accepted/su);
  assert.deepEqual(calls[0], ["/usr/bin/xcrun", [
    "notarytool", "submit", "/tmp/python-content-id.zip",
    "--keychain-profile", "catalyst-notary", "--output-format", "json",
  ]]);
  assert.deepEqual(calls[1], ["/usr/bin/xcrun", [
    "notarytool", "info", "runtime-submission",
    "--keychain-profile", "catalyst-notary", "--output-format", "json",
  ]]);
});

test("fails a rejected Runtime component notarization immediately", async () => {
  const waits = [];
  await assert.rejects(notarizeMacArchive({
    archivePath: "/tmp/rejected.zip",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (_command, args) => ({
    stdout: JSON.stringify(args[1] === "submit"
      ? { id: "runtime-rejected", status: "In Progress" }
      : { id: "runtime-rejected", status: "Invalid" }),
    stderr: "",
  }), {
    sleep: async (milliseconds) => waits.push(milliseconds),
    now: () => 0,
  }), /notarization status Invalid.*runtime-rejected/u);
  assert.deepEqual(waits, []);
});

test("bounds a pending Runtime component notarization by a hard deadline", async () => {
  let currentTime = 0;
  let infoCalls = 0;
  await assert.rejects(notarizeMacArchive({
    archivePath: "/tmp/pending.zip",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (_command, args) => {
    if (args[1] === "info") infoCalls += 1;
    return {
      stdout: JSON.stringify({ id: "runtime-pending", status: "In Progress" }),
      stderr: "",
    };
  }, {
    sleep: async (milliseconds) => { currentTime += milliseconds; },
    now: () => currentTime,
    pollIntervalMs: 30_000,
    timeoutMs: 60_000,
    log: () => {},
  }), /timed out after 60 seconds.*runtime-pending/u);
  assert.equal(infoCalls, 3);
});

test("rejects a Runtime notarization submit response without an identity", async () => {
  let infoCalls = 0;
  await assert.rejects(notarizeMacArchive({
    archivePath: "/tmp/missing-id.zip",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (_command, args) => {
    if (args[1] === "info") infoCalls += 1;
    return { stdout: JSON.stringify({ status: "In Progress" }), stderr: "" };
  }), /missing submission ID/u);
  assert.equal(infoCalls, 0);
});

test("preserves the submission identity when a Runtime status query fails", async () => {
  await assert.rejects(notarizeMacArchive({
    archivePath: "/tmp/network-error.zip",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (_command, args) => {
    if (args[1] === "info") throw new Error("Apple status endpoint unavailable");
    return {
      stdout: JSON.stringify({ id: "runtime-network-error", status: "In Progress" }),
      stderr: "",
    };
  }), /status endpoint unavailable.*runtime-network-error/su);
});

test("fails closed on an unknown Runtime notarization status", async () => {
  await assert.rejects(notarizeMacArchive({
    archivePath: "/tmp/unknown-status.zip",
    credentials: { keychainProfile: "catalyst-notary" },
  }, async (_command, args) => ({
    stdout: JSON.stringify({
      id: "runtime-unknown-status",
      status: args[1] === "submit" ? "In Progress" : "Processing",
    }),
    stderr: "",
  }), { log: () => {} }), /unknown notarization status Processing.*runtime-unknown-status/su);
});

test("uses App Store Connect credentials for Runtime submit and status polling", async () => {
  const calls = [];
  await notarizeMacArchive({
    archivePath: "/tmp/python-content-id.zip",
    credentials: {
      apiKey: "/tmp/AuthKey_TEST.p8",
      apiKeyId: "TESTKEY123",
      apiIssuer: "00000000-0000-0000-0000-000000000000",
    },
  }, async (command, args) => {
    calls.push([command, args]);
    return {
      stdout: JSON.stringify({ id: "runtime-submission", status: args[1] === "submit"
        ? "In Progress"
        : "Accepted" }),
      stderr: "",
    };
  }, { log: () => {} });
  const credentials = [
    "--key", "/tmp/AuthKey_TEST.p8",
    "--key-id", "TESTKEY123",
    "--issuer", "00000000-0000-0000-0000-000000000000",
  ];
  assert.deepEqual(calls[0][1], [
    "notarytool", "submit", "/tmp/python-content-id.zip",
    ...credentials, "--output-format", "json",
  ]);
  assert.deepEqual(calls[1][1], [
    "notarytool", "info", "runtime-submission",
    ...credentials, "--output-format", "json",
  ]);
});

test("retries stapling while Apple's notarization ticket is still propagating", async () => {
  const calls = [];
  const waits = [];
  let stapleAttempts = 0;

  await notarizeAndVerifyMacArtifacts({
    appPath: "/tmp/Cata.app",
    dmgPath: "/tmp/Catalyst-Preview.dmg",
    credentials: {
      keychainProfile: "catalyst-notary",
    },
  }, async (command, args) => {
    calls.push([command, args]);
    if (args[0] === "notarytool") {
      return { stdout: JSON.stringify({ id: "submission-id", status: "Accepted" }), stderr: "" };
    }
    if (args[0] === "stapler" && args[1] === "staple" && stapleAttempts++ < 2) {
      throw new Error(
        "xcrun failed: CloudKit query failed due to Record not found. "
        + "Could not find base64 encoded ticket. Error 65.",
      );
    }
    return { stdout: "", stderr: "" };
  }, {
    sleep: async (milliseconds) => waits.push(milliseconds),
  });

  assert.equal(stapleAttempts, 4);
  assert.deepEqual(waits, [15_000, 15_000]);
  assert.deepEqual(
    calls
      .filter(([, args]) => args[0] === "stapler" && args[1] === "staple")
      .map(([, args]) => args[2]),
    [
      "/tmp/Cata.app",
      "/tmp/Cata.app",
      "/tmp/Cata.app",
      "/tmp/Catalyst-Preview.dmg",
    ],
  );
});

test("rejects an invalid notarization result before attempting to staple", async () => {
  const calls = [];
  await assert.rejects(
    notarizeAndVerifyMacArtifacts({
      appPath: "/tmp/Cata.app",
      dmgPath: "/tmp/Catalyst-Preview.dmg",
      credentials: {
        keychainProfile: "catalyst-notary",
      },
    }, async (command, args) => {
      calls.push([command, args]);
      return {
        stdout: JSON.stringify({ id: "invalid-submission", status: "Invalid" }),
        stderr: "",
      };
    }),
    /notarization status Invalid.*invalid-submission/u,
  );
  assert.equal(calls.length, 1);
});

test("the DMG is signed on a formal macOS release", async () => {
  const previous = {
    platform: process.env.CATALYST_ELECTRON_PLATFORM,
    release: process.env.CATALYST_MACOS_RELEASE,
    identity: process.env.APPLE_SIGNING_IDENTITY,
    team: process.env.APPLE_TEAM_ID,
    squirrelFramework: process.env.CATALYST_SQUIRREL_FRAMEWORK,
    workbenchCommit: process.env.CATALYST_WORKBENCH_COMMIT,
  };
  process.env.CATALYST_ELECTRON_PLATFORM = "darwin-arm64";
  process.env.CATALYST_MACOS_RELEASE = "1";
  process.env.APPLE_SIGNING_IDENTITY = IDENTITY;
  process.env.APPLE_TEAM_ID = TEAM_ID;
  process.env.CATALYST_SQUIRREL_FRAMEWORK = "/tmp/Squirrel.framework";
  process.env.CATALYST_WORKBENCH_COMMIT = "a".repeat(40);
  try {
    const config = (await import("../../../../apps/desktop/electron-builder.config.mjs")).default;
    // dmg-builder signs only on a strict `=== true`, and unset means unsigned: 0.1.19 shipped a
    // notarized, stapled disk image that Gatekeeper still rejected with "no usable signature".
    assert.equal(config.dmg.sign, true);
    // electron-builder rejects the certificate-type prefix that `codesign --sign` requires.
    assert.equal(config.mac.identity, "Example Company (ABCDEFGHIJ)");
  } finally {
    process.env.CATALYST_ELECTRON_PLATFORM = previous.platform;
    process.env.CATALYST_MACOS_RELEASE = previous.release;
    process.env.APPLE_SIGNING_IDENTITY = previous.identity;
    process.env.APPLE_TEAM_ID = previous.team;
    process.env.CATALYST_SQUIRREL_FRAMEWORK = previous.squirrelFramework;
    process.env.CATALYST_WORKBENCH_COMMIT = previous.workbenchCommit;
  }
});

test("uses App Store Connect API key credentials for CI notarization", async () => {
  const calls = [];
  await notarizeAndVerifyMacArtifacts({
    appPath: "/tmp/Cata.app",
    dmgPath: "/tmp/Catalyst-Preview.dmg",
    credentials: {
      apiKey: "/tmp/AuthKey_TEST.p8",
      apiKeyId: "TESTKEY123",
      apiIssuer: "00000000-0000-0000-0000-000000000000",
    },
  }, async (command, args) => {
    calls.push([command, args]);
    if (args[0] === "notarytool") {
      return { stdout: JSON.stringify({ id: "submission-id", status: "Accepted" }), stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });

  assert.deepEqual(calls[0], ["/usr/bin/xcrun", [
    "notarytool", "submit", "/tmp/Catalyst-Preview.dmg",
    "--key", "/tmp/AuthKey_TEST.p8",
    "--key-id", "TESTKEY123",
    "--issuer", "00000000-0000-0000-0000-000000000000",
    "--wait", "--output-format", "json",
  ]]);
});

function signatureDetails(teamId, { hardened }) {
  return {
    stdout: "",
    stderr: [
      "Authority=Developer ID Application: Example Company (ABCDEFGHIJ)",
      "Timestamp=Jul 29, 2026 at 12:00:00",
      `TeamIdentifier=${teamId}`,
      hardened ? "flags=0x10000(runtime) hashes=13+7 location=embedded" : "flags=0x0(none)",
      "",
    ].join("\n"),
  };
}
