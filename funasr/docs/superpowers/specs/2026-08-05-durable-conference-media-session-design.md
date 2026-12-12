# Durable Conference Media Session Design

## Goal

Make FunASR the sole authority for live meeting media sessions. A live meeting must survive an intentional interruption or process exit, continue recording into the same durable session, finish into verified audio artifacts, and optionally publish a lossy mixed M4A without changing the authoritative transcript.

Online meetings must remain correct when the microphone and system loopback use different native sample rates or independent device clocks. The authoritative recognition inputs remain separate, timestamp-aligned microphone and system tracks.

## Existing Foundation

The runtime already provides these durable building blocks:

- microphone and system capture are normalized independently to 16 kHz mono PCM16;
- WASAPI, CoreAudio, and ScreenCaptureKit preserve native capture timing on normalized packets;
- the portable conference timeline aligns startup offsets, drift, gaps, and overlaps before AEC;
- online sessions append equal-length microphone and system PCM tracks;
- AEC3 receives system audio as render input and produces a cleaned microphone track;
- synchronization and AEC diagnostics are committed transactionally per session;
- interrupted sessions can be inspected, continued, recovered, and sealed;
- normal finalization transcribes microphone and system recordings independently and merges transcript events by timestamp;
- `session.json`, PCM tracks, `segments.jsonl`, and speaker windows survive process exit.

The remaining boundaries are:

- completed-session WAV sealing and interrupted-session recovery still use separate commands;
- the stdio service protocol does not expose inspect, interrupt, continue, or durable finish operations;
- Workbench compensates by owning child processes, reading FunASR session files, and sequencing recovery and sealing itself;
- no production M4A encoder or artifact manifest exists.

## Current Implementation Slice

The next independently shippable slice is the FunASR artifact and finish boundary.
It does not change capture, ASR, speaker assignment, or the authoritative PCM format.

- `finish-live` becomes the caller-facing command for a lease-free durable session. It
  recovers any unprocessed transcript tail when the session is not yet completed,
  seals the authoritative tracks, publishes requested exports, and returns the
  committed artifact manifest.
- A session that is still owned by a live process fails with `live_session_in_use`.
  The later stdio protocol slice calls the same artifact publisher after stopping its
  in-process capture pipeline, so there is still one publication implementation.
- `seal-live` remains as a compatibility command during Workbench migration and calls
  the same WAV publication layer without requesting M4A.
- `artifacts.json` schema version 1 is written only after every requested artifact has
  been verified. Repeating the same request returns the existing manifest without
  rewriting valid files. A changed export request rebuilds only the missing or invalid
  derived artifacts and republishes the manifest atomically.
- The first slice ends at the FunASR CLI/library boundary. Versioned stdio operations
  and removal of Workbench file/process orchestration are separate follow-on slices,
  each with its own compatibility tests and pull request.

## Considered Approaches

### 1. Mix the two sealed WAV files after the meeting

This is the smallest M4A change but does not fix capture-clock drift or AEC alignment. A mixed file may contain delayed residual echo and must not become an ASR input. Rejected as the media-session architecture; retained only as the final export stage after aligned tracks exist.

### 2. Add timestamped capture and a portable conference timeline synchronizer

Selected. Each native capture adapter preserves a monotonic timestamp for the first normalized output sample. A platform-independent synchronizer maps both sources onto one 16 kHz session timeline, corrects small drift gradually, represents real gaps as silence, and emits aligned 10 ms blocks to AEC and durable storage.

This keeps platform-specific timestamp extraction small, makes the difficult synchronization behavior testable without hardware, and preserves the existing AEC, Nano, speaker, and transcript boundaries.

### 3. Replace capture with one platform-specific aggregate audio graph

A single CoreAudio aggregate device or Windows audio graph could share a clock on some hardware, but it would create two separate lifecycle implementations, would not cover every external USB device, and would make interruption recovery platform-specific. Rejected.

## Authoritative Media Boundaries

The runtime owns four distinct media concepts:

1. **Native capture packets** carry source PCM plus capture metadata.
2. **Aligned authoritative tracks** are 16 kHz mono PCM16 on the shared session timeline:
   - AEC-clean microphone;
   - original system audio.
3. **Recognition results** are produced independently from the two authoritative tracks and merged by session timestamps.
4. **Playback exports** such as mixed M4A are derived only after authoritative media and transcript finalization. They are never used for continuation, recovery, AEC, speaker extraction, or recognition.

The runtime must retain the authoritative PCM tracks until recovery, transcript finalization, export verification, and artifact-manifest publication have all committed successfully.

## Timestamped Capture Contract

Add a capture packet with:

- normalized 16 kHz mono PCM16 samples;
- `first_sample_time_ns`, measured on a monotonic host clock;
- a flag indicating whether the timestamp came from native capture metadata or from the sequential compatibility fallback;
- `sample_rate`, meaning the PCM sample rate represented by `samples` (16,000 for the normalized production adapters). Hardware input rate remains an adapter-internal normalization detail and is not described by this field.

`IAudioCapture::read()` remains available for microphone-only and compatibility callers. A new virtual timestamped read has a default adapter that assigns a sequential synthetic timeline, so existing test captures and non-conference callers remain source compatible. Production conference microphone and system adapters must override the timestamped read.

Platform mappings:

- Windows WASAPI converts `qpc_position` to monotonic nanoseconds for both microphone and loopback packets.
- macOS CoreAudio converts `AudioTimeStamp::mHostTime` through `AudioConvertHostTimeToNanos`.
- macOS ScreenCaptureKit converts every `CMSampleBuffer` presentation timestamp from its generation-bound `SCStream` synchronization clock to `CMClockGetHostTimeClock()` with `CMSyncConvertTime`, then performs a checked rational conversion to nanoseconds. This compensates the current clock relationship and drift while placing ScreenCaptureKit PTS in the same `mach_absolute_time()`-based host domain as CoreAudio `mHostTime`. Runtime selector lookup avoids a compile dependency on the newer property: only a runtime where the selector is absent uses the documented legacy direct-host-clock PTS interpretation; a present but null clock or invalid conversion fails closed. Callback delivery time is never an anchor.

The timestamp describes the first normalized output sample. For ScreenCaptureKit, a portable resampler tracker observes every mapped callback start and end. Before the normalizer consumes a callback, the tracker prepares its possible first-output timestamp by computing the exact pending duration as `cumulative_native_frames / native_rate - cumulative_emitted_samples / 16000`, rounding that rational duration to the nearest nanosecond with half-way values away from zero, and subtracting it from the newly mapped callback start. The actual emitted count is committed afterward through an opaque, state-revision-bound preparation. A short backwards mapping is therefore converted to an explicit old-tail/new-segment boundary before resampler mutation; an impossible post-mutation commit failure invalidates the resampler rather than timestamping its tail from stale counters. Empty output still advances the native-frame observation, while a flush timestamps the old tail from the last mapped callback end. Format, epoch, and timestamp-discontinuity boundaries flush the old segment before resetting its counters. This preserves normalizer buffering without hiding gradual device-clock drift behind the first anchor.

## Conference Timeline Synchronization

A platform-independent `ConferenceTimelineSynchronizer` owns one normalized queue per source and a shared session origin.

Before both sources have established the origin, `ConferenceCapture` pulls at most one packet from each source per read cycle so neither bounded platform queue is starved. Each source has a two-second pre-origin horizon of 32,000 normalized samples. A single indivisible adapter packet that crosses the horizon is retained intact in one staging slot; no further packet is pulled for that source until the origin initializes. Reaching the horizon returns `Timeout` as backpressure, without busy-spinning, dropping, splitting, or rewriting already accepted audio. Thus pre-origin memory is bounded by 32,000 samples plus one bounded adapter packet per source.

- The origin is the earliest native timestamp observed during startup.
- Source samples are placed at canonical positions computed at 16,000 samples per second relative to the origin.
- The synchronizer emits only aligned 160-sample blocks, representing exactly 10 ms.
- A source that starts later contributes silence before its first packet.
- A native timestamp gap of at least 20 ms is a discontinuity and contributes explicit silence; it is counted and never shifts later audio earlier.
- Timestamp overlap of at least 20 ms is a discontinuity; already published time is never rewritten, and overlapped source samples are discarded and counted.
- Smaller accumulated timing error is treated as device-clock drift. Correction is spread across later audio at no more than one sample per 10 ms block using linear interpolation rather than inserting or deleting a whole block.
- Timestamp jitter is filtered before estimating drift. Diagnostics expose observed offset, correction samples, discontinuity samples, and an estimated drift in parts per million.
- A sequential fallback source retains the current equal-length behavior but marks synchronization diagnostics as non-authoritative.

AEC receives the aligned system block first and aligned microphone block second. Durable online storage accepts only equal-length blocks emitted by this synchronizer.

Starting an already-started conference is an explicit restart. The old microphone and system producers are stopped and joined before synchronization state, diagnostics, or AEC state is reset and before either new producer starts. A source-compatible default `IEchoCanceller::reset()` hook keeps legacy cancellers buildable; WebRTC AEC recreates its adaptive instance and clears all accumulated statistics for each session. A partial restart failure aborts every producer whose start was attempted and leaves no old or half-started child running. CoreAudio teardown also uninitializes and disposes a partially created `AudioUnit` when startup fails before the adapter reaches its started state.

## Interruption and Completion State Machine

FunASR owns the media state machine:

```text
capturing --interrupt--> interrupted --continue--> capturing
capturing -------------------finish-----------------> finalizing
interrupted -----------------finish-----------------> finalizing
finalizing -----------------------------------------> completed
```

The persisted spelling of the existing `capture-stopped` state remains readable. New APIs expose it as the semantic state `interrupted` without rewriting old sessions solely for migration.

Operations are idempotent for the same session identity:

- `inspect` returns durable state, track geometry, synchronization diagnostics, and committed artifacts.
- `interrupt` stops capture without draining or sealing and retains a resumable lease-free session.
- `continue` reacquires the session lease and appends on the existing aligned timeline.
- `finish` internally stops capture when necessary, recovers the unprocessed transcript tail, seals authoritative tracks, creates requested exports, verifies them, and atomically publishes the artifact manifest.

Normal and interrupted completion call the same `finish` implementation. A process exit at any step leaves either the previous committed manifest or retryable temporary output; it never publishes a partial artifact as completed.

## Artifact Manifest and M4A Export

`artifacts.json` is the only media-publication contract. Each entry includes role, source, path, container, codec, sample rate, channels, duration samples, byte size, and SHA-256.

The first export profile is:

- file name: `recording.m4a`;
- container: ISO base media/M4A;
- codec: AAC-LC;
- sample rate: 16 kHz;
- channels: one;
- target bit rate: 48 kbit/s;
- sources: aligned AEC-clean microphone plus aligned original system audio;
- mix gain: 0.5 per source, which guarantees integer full-scale headroom before encoding;
- publication: encode to a temporary file, flush, reopen through FFmpeg, verify codec, duration, geometry, and decodability, then atomically rename and commit the manifest.

The mixed M4A is a convenience artifact. Enabling or disabling it must produce byte-identical authoritative PCM and identical transcript events. Separate microphone and system WAV artifacts remain supported during migration and for diagnostics.

## Service Protocol and Workbench Boundary

Extend the versioned stdio protocol with session-scoped requests:

- `realtime.inspect`;
- `realtime.interrupt`;
- `realtime.continue`;
- `realtime.finish` with requested export profiles.

Completion events return the artifact manifest rather than fixed file names. Protocol operations map directly to the FunASR media state machine and never expose subprocess identifiers.

After Workbench adopts the protocol, it retains only meeting/account ownership, UI actions, business lifecycle, and archive publication. It must stop reading `session.json`, parsing `segments.jsonl`, tracking finalizer PIDs, invoking `recover-live`/`seal-live`, and assuming WAV names.

## Failure Handling

- Missing or invalid native timestamps fail closed for production conference adapters; the synthetic fallback is explicit in diagnostics and reserved for compatibility/test sources.
- A failed capture source is distinct from a clean `Finished`: `ConferenceCapture` observes errors independently before and immediately after an adapter read, rejects a packet returned alongside an already-visible terminal error, retains the first originating error even if AEC later fails while draining, aborts both producers, marks both synchronizer sources finished, and drains only audio already accepted by the conference synchronizer or its single staging slots. A perpetually live peer cannot keep an errored conference open.
- WASAPI clean `stop()` preserves timestamped packets so reads can drain them before `Finished`; the next `start()` clears any undrained prior-session queue. Timestamp-terminal and explicit-abort discards are counted as dropped samples, and timestamp-terminal preserves its originating error.
- Apple adapters enqueue any accepted normalizer/resampler tail before publishing queue terminal state. ScreenCaptureKit synchronously latches the first error while its generation is current, gives exactly one stop operation ownership of that generation, blocks restart while the owner releases the lifecycle lock to drain its serial producer queue, and invalidates/clears state only when the same owner completes. Stop therefore cannot erase a queued error, deadlock against a delegate callback, or tear down a newer session. CoreAudio callbacks only request terminal handling and a control worker performs the flush and publication outside the real-time callback.
- AEC failure remains explicit and never falls back to naive subtraction.
- Synchronization discontinuities do not fail the meeting unless configured limits are exceeded; they remain visible in diagnostics and the manifest.
- AEC diagnostic publication serializes the complete backup/replace/rollback transaction process-wide per canonical output directory, so concurrent sinks publish one coherent five-file generation while retaining rollback guarantees.
- M4A encoding failure leaves authoritative PCM and transcript completion intact but keeps `finish` retryable until the requested export succeeds or the caller changes the export profile.
- Temporary export files are never reported as artifacts and are safe to replace on retry.

## Testing

All behavior changes follow red-green-refactor test cycles.

1. Timestamped capture compatibility preserves existing sequential callers.
2. The synchronizer aligns unequal startup timestamps and arbitrary packet sizes into 10 ms blocks.
3. 44.1, 48, and 96 kHz native-source metadata all map to duration-correct 16 kHz output.
4. Synthetic clocks with -200, -100, +100, and +200 ppm drift remain within one 10 ms block over a simulated two-hour session without whole-block discontinuities. Adapter-level ScreenCaptureKit seam tests also run actual streaming normalization with one-second callbacks at both +/-200 ppm, including buffered empty output and terminal tails, before passing packets through the conference synchronizer.
5. Timestamp gaps and overlaps are represented and counted without shifting later time.
6. AEC receives aligned render/capture blocks and retains double-talk behavior.
7. Interrupt/continue preserves timeline offsets and appends without overwriting samples.
8. Normal finish and interrupted finish produce the same durable state and artifact manifest.
9. M4A export is atomic, decodable, duration-correct, and idempotent.
10. Transcript results and authoritative PCM hashes are identical with M4A export enabled and disabled.
11. Protocol tests cover inspect, interrupt, continue, finish, duplicate requests, and process restart.
12. Existing capture, AEC, Nano session, recovery, sealing, serve, and packaging tests continue to pass.

Platform acceptance uses at least one built-in and one external USB microphone. A one-hour online meeting must report no unaccounted timeline shift, no capture drops, bounded drift correction, and no duplicated far-end speech in the final transcript. macOS acceptance runs on the macOS worker; Windows acceptance runs on the Windows host.

## Migration Order

1. Introduce timestamped capture packets and the portable synchronizer without changing persisted session format.
2. Integrate WASAPI timestamps and verify Windows external-device behavior.
3. Integrate CoreAudio and ScreenCaptureKit timestamps and verify macOS behavior.
4. Persist synchronization diagnostics and continuation anchors.
5. Unify recovery, sealing, and normal completion behind idempotent `finish`.
6. Add the artifact manifest and M4A export.
7. Expose the complete stdio protocol.
8. Move Workbench to the protocol and delete duplicated media orchestration.

Each step leaves a working runtime and preserves compatibility with existing durable live-session directories.

## Non-Goals

- Using mixed audio as an ASR or recovery input.
- Publishing participant identities from meeting-platform metadata.
- Changing Nano, VAD, punctuation, or CAM++ models.
- Deleting authoritative PCM immediately after export.
- Implementing stereo or music-quality archival audio in the first export profile.
- Requiring Workbench changes before the FunASR protocol and compatibility tests are complete.
