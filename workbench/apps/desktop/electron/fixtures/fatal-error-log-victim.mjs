import { installHostErrorCapture } from "../error-log.mjs";
import { persistFatalRecordDetached } from "../fatal-error-log.mjs";
import { installEarlyFailureGuards } from "../startup-failure-reporter.mjs";

const [root] = process.argv.slice(2);
installEarlyFailureGuards({
  report: async () => true,
  notifyFailure: async () => undefined,
});
installHostErrorCapture(process, () => undefined, {
  persistFatal: (record) => persistFatalRecordDetached(root, record),
});
const fatal = new Error("password=fatal-child-secret");
fatal.stack = "stack-must-not-cross";
throw fatal;
