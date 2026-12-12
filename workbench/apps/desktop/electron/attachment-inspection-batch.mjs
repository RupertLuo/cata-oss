// Boundary: admits a bounded attachment batch before any payload bytes are materialized.

export const ATTACHMENT_ADMISSION_DEFAULTS = Object.freeze({
  maxAggregateBytes: 256 * 1024 * 1024,
  maxConcurrent: 4,
  maxCount: 32,
  maxInFlightBytes: 48 * 1024 * 1024,
  maxItemBytes: 48 * 1024 * 1024,
  maxQueuedBytes: 256 * 1024 * 1024,
  maxQueuedCount: 64,
});

const ADMISSION_FAILURES = {
  aggregate: {
    action: "Remove attachments until the total is within the limit.",
    code: "attachment_aggregate_size_limit_exceeded",
    message: "Selected attachments must total 256 MiB or less.",
    retryable: false,
  },
  count: {
    action: "Remove attachments until no more than 32 remain.",
    code: "attachment_count_limit_exceeded",
    message: "No more than 32 attachments can be selected at once.",
    retryable: false,
  },
  item: {
    action: "Remove the oversized attachment and retry.",
    code: "attachment_size_limit_exceeded",
    message: "Each attachment must be 48 MiB or smaller.",
    retryable: false,
  },
  overloaded: {
    action: "Wait for current attachment work to finish, then retry.",
    code: "attachment_admission_overloaded",
    message: "Attachment inspection is busy. Try again shortly.",
    retryable: true,
  },
};

export async function inspectAttachmentBatch(paths, {
  admit,
  itemSizesOf = (value) => [sizeOf(value)],
  limits = ATTACHMENT_ADMISSION_DEFAULTS,
  materialize,
  reportFailure,
  scheduler = createAttachmentAdmissionScheduler(limits),
  sizeOf,
}) {
  if (paths.length > limits.maxCount) return attachmentAdmissionFailure("count");
  const admittedOutcomes = await settleBounded(
    paths,
    scheduler,
    () => 1,
    admit,
  );
  const admissionOverload = overloadedFailure(admittedOutcomes);
  if (admissionOverload) return admissionOverload;
  const admitted = admittedOutcomes.flatMap((outcome) => (
    outcome.status === "fulfilled" ? [outcome.value] : []
  ));
  const admissionFailures = admittedOutcomes.flatMap((outcome, index) => (
    outcome.status === "rejected" ? [reportFailure(paths[index], outcome.reason)] : []
  ));
  if (admissionFailures.length > 0) {
    return inspectionFailure(admitted.length, admissionFailures);
  }

  const itemSizes = admitted.flatMap(itemSizesOf);
  if (itemSizes.length > limits.maxCount) return attachmentAdmissionFailure("count");
  // Declared sizes are only sanity checked. They describe bytes on disk, and an attachment
  // reaches the model as a path, so a large document is never read here and its size is not
  // a budget to spend.
  for (const bytes of itemSizes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return attachmentAdmissionFailure("item");
  }
  // The byte budget applies to what actually gets loaded. `sizeOf` reports zero for anything
  // that is only inspected in place, so this bounds image previews and pasted content while
  // leaving documents alone.
  let aggregateBytes = 0;
  for (const item of admitted) {
    const bytes = sizeOf(item);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limits.maxItemBytes) {
      return attachmentAdmissionFailure("item");
    }
    if (aggregateBytes > limits.maxAggregateBytes - bytes) {
      return attachmentAdmissionFailure("aggregate");
    }
    aggregateBytes += bytes;
  }

  const outcomes = await settleBounded(
    admitted,
    scheduler,
    sizeOf,
    materialize,
  );
  const materializationOverload = overloadedFailure(outcomes);
  if (materializationOverload) return materializationOverload;
  const attachments = outcomes.flatMap((outcome) => (
    outcome.status === "fulfilled" ? [outcome.value] : []
  ));
  const failures = outcomes.flatMap((outcome, index) => (
    outcome.status === "rejected" ? [reportFailure(paths[index], outcome.reason)] : []
  ));
  return failures.length === 0 ? attachments : inspectionFailure(attachments.length, failures);
}

export function attachmentAdmissionFailure(kind) {
  return { status: "failed", ...ADMISSION_FAILURES[kind] };
}

function inspectionFailure(successCount, failures) {
  return {
    status: "failed",
    code: successCount > 0
      ? "attachment_inspect_partial_failed"
      : "attachment_inspect_failed",
    message: successCount > 0
      ? "Some selected attachments could not be inspected."
      : "The selected attachments could not be inspected.",
    diagnostic: failures[0].diagnostic,
  };
}

export function createAttachmentAdmissionScheduler(limits = ATTACHMENT_ADMISSION_DEFAULTS) {
  const effectiveLimits = { ...ATTACHMENT_ADMISSION_DEFAULTS, ...limits };
  const queue = [];
  let activeBytes = 0;
  let activeCount = 0;
  let retainedBytes = 0;
  let retainedCount = 0;

  const drain = () => {
    while (queue.length > 0 && activeCount < effectiveLimits.maxConcurrent) {
      const next = queue[0];
      if (activeCount > 0 && activeBytes + next.bytes > effectiveLimits.maxInFlightBytes) break;
      queue.shift();
      activeCount += 1;
      activeBytes += next.bytes;
      const finish = (settle, value) => {
        activeCount -= 1;
        activeBytes -= next.bytes;
        retainedCount -= 1;
        retainedBytes -= next.bytes;
        drain();
        settle(value);
      };
      void Promise.allSettled([
        Promise.resolve().then(next.operation),
      ]).then(([outcome]) => {
        if (outcome.status === "fulfilled") finish(next.resolve, outcome.value);
        else finish(next.reject, outcome.reason);
      });
    }
  };

  return {
    schedule(bytes, operation) {
      const retainedOperationBytes = Math.max(1, bytes);
      if (retainedCount >= effectiveLimits.maxQueuedCount
        || retainedBytes > effectiveLimits.maxQueuedBytes - retainedOperationBytes) {
        return Promise.reject(attachmentAdmissionFailure("overloaded"));
      }
      retainedCount += 1;
      retainedBytes += retainedOperationBytes;
      return new Promise((resolve, reject) => {
        queue.push({ bytes: retainedOperationBytes, operation, reject, resolve });
        drain();
      });
    },
  };
}

function overloadedFailure(outcomes) {
  return outcomes.find((outcome) => (
    outcome.status === "rejected"
      && outcome.reason?.code === "attachment_admission_overloaded"
  ))?.reason;
}

function settleBounded(values, scheduler, sizeOf, operation) {
  return Promise.all(values.map((value) => scheduler.schedule(
    sizeOf(value),
    () => operation(value),
  ).then(
    (result) => ({ status: "fulfilled", value: result }),
    (reason) => ({ status: "rejected", reason }),
  )));
}
