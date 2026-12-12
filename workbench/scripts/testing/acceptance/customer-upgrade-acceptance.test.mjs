import assert from "node:assert/strict";
import test from "node:test";

import {
  CUSTOMER_UPGRADE_ACCEPTANCE_CHECKS,
  runCustomerUpgradeAcceptance,
} from "./customer-upgrade-acceptance.mjs";

test("customer upgrade gate covers each Workbench business recovery boundary", () => {
  assert.deepEqual(
    CUSTOMER_UPGRADE_ACCEPTANCE_CHECKS.map(({ id }) => id),
    [
      "storage-relocation",
      "renderer-history-and-business-ready",
      "event-replay-ack",
      "conversation-continue",
      "account-outage-boundary",
      "account-lkg-degraded-boundary",
      "account-thread-artifact-owner",
      "account-project-task-owner",
      "meeting-job-recovery",
      "meeting-live-recovery-order",
      "automation-run-recovery",
    ],
  );
  assert.equal(
    CUSTOMER_UPGRADE_ACCEPTANCE_CHECKS.some(({ command, args }) => (
      `${command} ${args.join(" ")}`.includes("catalyst-codex-private")
    )),
    false,
  );
});

test("acceptance runner stops at the first failed business proof", () => {
  const calls = [];
  const report = runCustomerUpgradeAcceptance({
    checks: [
      { id: "first", command: "first", args: [], cwd: "/tmp" },
      { id: "second", command: "second", args: [], cwd: "/tmp" },
    ],
    environment: { CATALYST_RELEASE_TOKEN: "must-not-leak", SAFE_VALUE: "ok" },
    run: (command, _args, options) => {
      calls.push({ command, environment: options.env });
      return { status: 1 };
    },
  });

  assert.equal(report.status, "failed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].environment.CATALYST_RELEASE_TOKEN, undefined);
  assert.equal(calls[0].environment.SAFE_VALUE, "ok");
});

test("acceptance runner rejects a successful Cargo command that collected no tests", () => {
  const report = runCustomerUpgradeAcceptance({
    checks: [{
      id: "cargo-zero-match",
      command: "cargo",
      args: ["test"],
      cwd: "/tmp",
      expectedPassedTests: 1,
    }],
    run: () => ({
      status: 0,
      stdout: "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored;\n",
      stderr: "",
    }),
  });

  assert.equal(report.status, "failed");
  assert.equal(report.checks[0].status, "failed");
});

test("acceptance runner accepts exactly one Cargo test and rejects an overbroad filter", () => {
  const check = {
    id: "cargo-match-count",
    command: "cargo",
    args: ["test"],
    cwd: "/tmp",
    expectedPassedTests: 1,
  };
  const runWithPassedCount = (passed) => runCustomerUpgradeAcceptance({
    checks: [check],
    run: () => ({
      status: 0,
      stdout: `running ${passed} tests\n\ntest result: ok. ${passed} passed; 0 failed; 0 ignored;\n`,
      stderr: "",
    }),
  });

  assert.equal(runWithPassedCount(1).status, "passed");
  assert.equal(runWithPassedCount(2).status, "failed");
});

test("acceptance runner does not expose desktop test account credentials to child checks", () => {
  const calls = [];
  runCustomerUpgradeAcceptance({
    checks: [{ id: "credentials", command: "credentials", args: [], cwd: "/tmp" }],
    environment: {
      CATALYST_TEST_ACCOUNT_EMAIL: "desktop-account@example.test",
      CATALYST_TEST_ACCOUNT_PASSWORD: "desktop-account-password",
      SAFE_VALUE: "ok",
    },
    run: (_command, _args, options) => {
      calls.push(options.env);
      return { status: 0 };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].CATALYST_TEST_ACCOUNT_EMAIL, undefined);
  assert.equal(calls[0].CATALYST_TEST_ACCOUNT_PASSWORD, undefined);
  assert.equal(calls[0].SAFE_VALUE, "ok");
});
