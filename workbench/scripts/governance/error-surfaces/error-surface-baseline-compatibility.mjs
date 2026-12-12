// Frozen-source compatibility only. These bindings exist solely so a historical
// Git baseline can be replayed byte-for-byte after a retired source file is gone.
// They are intentionally not part of the live error-surface policy.
export const BASELINE_TRUSTED_INJECTED_RECORDER_PARAMETERS = new Map([
  [
    "apps/desktop/electron/officecli-watch.mjs",
    new Map([
      [
        "reportFailure",
        {
          owners: new Set([
            "createOfficecliZoomController",
            "startOfficecliWatch",
            "stopOfficecliWatch",
          ]),
          recorderName: "createNativeOperationFailure",
        },
      ],
    ]),
  ],
]);
