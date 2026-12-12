# Nano-Only Meetily-Style Meeting Pipeline Design

## Goal

Replace both the online and offline Paraformer recognition paths with one
Fun-ASR-Nano pipeline that behaves like Meetily: capture continuously, close a
speech segment after silence, decode the complete segment asynchronously, and
publish only stable transcript text.

The production path must retain the existing adaptive device conversion,
macOS dual-source conference capture, AEC3 echo cancellation, and CAM++ speaker
recognition. It must support meetings of arbitrary duration without blocking
capture, imposing a finalization timeout, or loading the full meeting into
memory.

## User Experience

Live transcription is intentionally segment-level rather than token-level:

1. While speech is active, Workbench displays a listening or recognizing state.
2. Silero VAD closes a segment after 400 ms of silence.
3. The segment includes 300 ms of leading context and 400 ms of trailing
   context for Nano decoding.
4. Nano returns one complete text result.
5. Workbench receives the complete result and may reveal it with an
   approximately 800 ms typewriter animation.

There is no replaceable ASR partial. Once a segment's Nano text and timestamps
are published, they never change. Speaker labels may change only while their
CAM++ clustering window remains open.

The padding is decoder context only. Public start and end timestamps use the
unpadded VAD speech range, so padding never creates overlapping transcript
time ranges or shifts later segments.

Stopping a recording stops capture immediately and moves the session into a
background finalizing state. The user can leave the page. Workbench does not
send the transcript to a skill or agent until the user enters an optional
prompt and explicitly sends it.

## Workbench Frontend Design

The Workbench experience adapts Meetily's recording transcript presentation
without replacing the existing meeting-minutes launcher. The four meeting
sources and minutes-style controls remain on the main page. Selecting an
in-person or online Live source opens a dedicated transcript drawer from the
right.

The pinned Meetily reference at commit `0281737` contributes these patterns:

- a persistent recording status bar with elapsed time;
- a listening empty state before the first closed speech segment;
- complete transcript segments revealed with an approximately 800 ms
  typewriter animation;
- a virtualized long transcript list;
- automatic following that pauses when the user scrolls away and exposes a
  return-to-latest action;
- explicit stopping, processing, saving, error, and recovery states.

Reference implementations are Meetily's pinned
[`TranscriptPanel`](https://github.com/Zackriya-Solutions/meetily/blob/0281737d87d26352fb0adc78c8c0975f691b23d1/frontend/src/app/_components/TranscriptPanel.tsx),
[`VirtualizedTranscriptView`](https://github.com/Zackriya-Solutions/meetily/blob/0281737d87d26352fb0adc78c8c0975f691b23d1/frontend/src/components/VirtualizedTranscriptView.tsx),
[`useTranscriptStreaming`](https://github.com/Zackriya-Solutions/meetily/blob/0281737d87d26352fb0adc78c8c0975f691b23d1/frontend/src/hooks/useTranscriptStreaming.ts),
[`useAutoScroll`](https://github.com/Zackriya-Solutions/meetily/blob/0281737d87d26352fb0adc78c8c0975f691b23d1/frontend/src/hooks/useAutoScroll.ts),
and transcript recovery components. These are behavioral references, not code
dependencies.

Workbench deliberately does not copy Meetily's transcript editing, automatic
summary generation, pause/resume controls, model selection, confidence UI, or
separate meeting-details workflow. The transcript remains immutable input for
the user's later skill/agent request.

### Right transcript drawer

On desktop, the drawer is a nonmodal surface anchored to the right edge with a
width of `clamp(420px, 38vw, 640px)`. It preserves the meeting launcher and
composer behind it. On narrow windows it becomes a full-width sheet. The
drawer owns presentation only; recording state lives in the shared Workbench
store and Core session, so unmounting or closing the drawer cannot stop or
discard a meeting.

The drawer header contains:

- meeting source (`线下会议` or `线上会议`);
- a recording/finalizing/completed state indicator;
- elapsed capture time while recording;
- compact source badges (`麦克风`, and for online meetings `系统音频` and
  `AEC3`);
- a close button that means “收起”, never “停止”.

While a meeting is active, Workbench also exposes a persistent shell-level
recording pill. It shows elapsed time and reopens the same drawer after the
user navigates or collapses it. Only one live meeting session may be active at
a time.

### Transcript viewport

The drawer body is a fixed-height, independently scrolling transcript
viewport. Before the first segment, it shows a pulsing listening indicator and
explains that text appears after the speaker pauses. It never fabricates an ASR
partial.

Rows are a presentation projection of immutable segments:

- adjacent segments with the same current speaker are visually grouped into
  one turn without mutating source records;
- each turn shows canonical or provisional `SPK<n>`, a compact start–end time,
  a consistent speaker color, and text;
- precise millisecond timestamps remain available to assistive text or a
  tooltip, not as the dominant visual label;
- speaker changes from an open CAM++ window may update that window's labels;
  committed turns do not move or change;
- the newest `segment.final` reveals its already complete text over about
  800 ms. If another segment arrives first, the previous animation completes
  immediately before the newest begins;
- reduced-motion preference disables the animation.

The list virtualizes long meetings so DOM size is bounded. It follows new
segments only while the user is within 100 px of the bottom. Manual upward
scrolling pauses following. A floating `回到最新` control includes the number
of unseen turns and resumes following when activated.

### Controls and lifecycle states

The drawer footer is sticky and state-specific:

- `idle`: primary `开始会议录音`;
- `starting`: disabled controls plus initialization status;
- `recording`: primary `停止并生成逐字稿` and secondary destructive
  `放弃本次录音`;
- `capture-stopped` / `finalizing`: progress for queued Nano segments and the
  current CAM++ window, plus an explanation that the drawer can be closed;
- `completed`: `逐字稿已生成` and a primary `回到输入框` action;
- `failed`: completed segment count, preserved-audio status, retry action when
  available, and explicit discard;
- `aborted`: close the drawer and return the source selector to idle.

Discard always requires confirmation because meetings cannot be re-recorded.
There is no “重新录制” shortcut and no transcript editor.

Stopping capture does not disable the rest of Workbench. The transcript
attachment is added to the composer only after `realtime.completed`. The
composer is then enabled and focused, but it is never submitted automatically.
The user may add a prompt or change the minutes style before sending.

### Recovery and accessibility

Workbench reattaches the drawer to recording or finalizing sessions discovered
on startup. It restores the segment list, state, elapsed duration, unseen-turn
count, and whether the user was following the latest transcript. A recoverable
session is shown in the shell recording pill rather than a blocking startup
dialog.

The viewport uses `role="log"` with polite announcements for complete turns.
State changes use a separate status region; failures use an alert region.
Buttons retain visible focus, keyboard operation, and unambiguous accessible
names. The typewriter effect never controls the accessible text value, which
is complete as soon as the stable segment arrives.

## Scope

The unified Nano pipeline serves these audio inputs:

- uploaded audio or video files;
- microphone-only live, in-person meetings;
- microphone plus system-audio live, online meetings.

Uploaded text transcripts bypass ASR and retain their existing normalization
and downstream workflow.

The first implementation milestone is a macOS Workbench development build.
The sidecar protocol and process boundary remain portable so Windows build and
packaging can follow without redesigning the pipeline.

## Selected Integration Approach

Run Silero VAD and Fun-ASR-Nano in a persistent local sidecar based on the
pinned sherpa-onnx implementation. The primary runtime owns capture, AEC3,
session persistence, CAM++, and Workbench protocol handling.

The sidecar is preferred over linking sherpa-onnx into the primary process.
The existing FunASR and CAM++ code is pinned to ONNX Runtime 1.16.1, while the
validated Nano implementation uses a newer sherpa-compatible ONNX Runtime.
Process isolation prevents dynamic symbol and ABI conflicts. It also gives the
parent a restartable failure boundary without making capture depend on Nano.

The Python evaluator remains an accuracy and performance harness only. Python,
a virtual environment, and a network listener are not production runtime
dependencies.

## Audio Capture and AEC Invariants

The Nano change starts after the existing capture boundary. It must not replace
or bypass `ConferenceCapture`.

For an online meeting, each 10 ms block follows this exact order:

1. Normalize microphone and system sources to 16 kHz mono while preserving
   real duration.
2. Feed the system block to AEC3 as the render reference.
3. Feed the microphone block to AEC3 and obtain the cleaned microphone block.
4. Append the cleaned microphone and original system block to separate durable
   files at the same absolute sample offset.
5. Notify the Nano sidecar of the common durable end offset.
6. Run independent VAD states for both tracks and place their closed segments
   into one shared Nano decode queue.

The raw microphone and system audio must never be directly mixed for ASR. This
prevents remote speech played through loudspeakers from appearing once in the
system channel and again as microphone echo. Existing device-rate adaptation,
unequal-chunk framing, startup silence, partial-tail handling, dropped-frame
reporting, and AEC diagnostics remain intact.

An in-person meeting uses only normalized microphone audio. It does not start
system capture or AEC3.

## Session Audio Timeline

The parent appends normalized PCM to a session-owned `audio.pcm` for file and
offline sessions. Online sessions instead append aligned
`audio-microphone.pcm` and `audio-system.pcm` files before making the common
sample range available to the sidecar. These files are the durable source of
truth for Nano, CAM++, crash recovery, and later repair. Capture never waits
for Nano inference or CAM++ clustering.

Sidecar input carries PCM for immediate VAD plus the absolute sample offset.
When VAD closes a segment, the queue records its source and durable offsets; it
does not retain unbounded PCM copies. Nano reads the padded range on demand. If the
sidecar exits, the parent restarts it and replays audio after the last
acknowledged sample offset.

There is no two-hour or eight-hour meeting-duration limit. Memory retains only
bounded capture buffers, the active VAD context, the current speaker window,
and speaker profile centroids. Disk exhaustion is an explicit session error;
it never causes silent audio loss.

## VAD and Nano Queue

Silero VAD uses the validated 16 kHz model and begins with these defaults:

- speech threshold: `0.3`;
- end silence: `400 ms`;
- minimum speech: `250 ms`;
- leading context: `300 ms`;
- trailing context: `400 ms`;
- maximum continuous speech segment: `15 s`.

The thresholds remain configuration values, but the packaged defaults are
versioned so file and live inputs behave identically.

The sidecar contains separate responsibilities:

- an input receiver that acknowledges sample offsets quickly;
- a VAD state machine that creates immutable segment ranges;
- a durable FIFO of segment metadata;
- one persistent Nano recognizer;
- one serial Nano worker that preserves chronological publication.

The recognizer uses the validated INT8 Fun-ASR-Nano export, CPU provider,
temperature `1e-6`, top-p `0.8`, seed `42`, ITN enabled, automatic language,
and no hotwords by default. It loads once per sidecar process.

Queue growth does not block capture. The queue contains small range records,
and audio remains on disk. A segment failure is retried once. A second failure
records the time range and error as retryable, then continues with later
segments. Paraformer is not a fallback.

## CAM++ Windowed Speaker Clustering

CAM++ produces an embedding for every eligible closed VAD segment. Embeddings
are persisted as they become available. Speaker clustering never waits until
the end of the whole meeting.

The default clustering schedule is:

- window duration: `8 minutes`;
- overlap with the previous window: `1 minute`;
- no default maximum number of speakers;
- canonical labels allocated by first confirmed occurrence.

Windows therefore advance every seven minutes: `[00:00, 08:00)`,
`[07:00, 15:00)`, and so on. The overlap segments are clustering evidence and
are not duplicated in the transcript.

The overlap is a strong cross-window anchor. For each new window:

1. Cluster embeddings inside the window.
2. Determine which new clusters contain already committed overlap segments.
3. Compare each new cluster centroid with the persistent speaker profile
   gallery.
4. Build a score from overlap votes and cosine similarity.
5. Apply one-to-one matching so conflicting clusters cannot both inherit one
   canonical speaker in the same window.
6. Allocate a new `SPK<n>` only for an unmatched cluster below the configured
   confidence threshold.
7. Update the matched speaker's profile gallery only with high-confidence,
   non-overlap samples.

Each canonical speaker keeps multiple recent centroids rather than one
unbounded average. This accommodates channel, distance, and voice-condition
changes without retaining every embedding forever.

Speaker labels in the currently open window are provisional. A window commit
may revise only that window. Committed windows, Nano text, and timestamps are
immutable. A low-confidence match remains provisional until more evidence is
available rather than rewriting a historical label.

Stopping capture closes and clusters only the final incomplete window. There
is no whole-meeting clustering pass. The clustering task runs in the background
and has no deadline.

## Sidecar and Workbench Events

The external event vocabulary is:

- `realtime.ready`;
- `realtime.listening`;
- `segment.final`;
- `speaker.window_updated`;
- `speaker.window_committed`;
- `realtime.capture_stopped`;
- `realtime.finalizing`;
- `realtime.completed`;
- `realtime.failed`;
- `realtime.aborted`.

There is no ASR `partial` event.

`segment.final` contains a stable session-local segment ID, start and end
milliseconds, Nano text, current speaker label, speaker-window ID, and
recognition timing. Speaker update events identify affected segment IDs and
their replacement labels. A committed-window event makes those labels
immutable.

`realtime.stop` flushes the audio normalizer and VAD, stops capture, emits
`realtime.capture_stopped`, and returns control without waiting for queued Nano
or CAM++ work. Progress events report queued, decoded, failed, embedded, and
committed counts. `realtime.completed` is emitted only after all possible Nano
segments and the final speaker window are committed and transcript artifacts
are atomically written.

## Durable Session Layout

Each session uses a recoverable directory:

```text
session.json              state, versions, and processing cursors
audio.pcm                 append-only 16 kHz mono audio
audio-microphone.pcm      online-only AEC-clean microphone track
audio-system.pcm          online-only original system-audio track
segments.jsonl            VAD ranges, Nano results, and errors
speaker-embeddings.bin    CAM++ embeddings
speaker-windows.jsonl     window mappings and canonical speaker IDs
queue.checkpoint.json     pending and completed Nano ranges
transcript.json           atomic final structured transcript
transcript.md             atomic final readable transcript
```

Metadata records are append-only or atomically replaced. `session.json`
distinguishes recording, capture-stopped, finalizing, completed, failed, and
aborted states. On startup, Core discovers nonterminal sessions and resumes
them. Workbench persists progress and can reattach after navigation or restart.

## Stop, Abort, and Failure Semantics

Normal stop is asynchronous and has no finalization timeout. A long meeting is
allowed to take proportionally longer to finish. Closing the Workbench page or
app does not mean abort; persisted work resumes when Core is available again.

Explicit abort stops capture, cancels pending sidecar and CAM++ work, marks the
session aborted, and removes temporary audio only through the existing
user-confirmed discard action. Completed transcript artifacts are never
deleted by abort.

Sidecar crashes trigger restart and replay from the acknowledged sample cursor.
Malformed or duplicate sidecar responses are rejected by session ID, segment
ID, range, and monotonic state transition. Individual failed segments remain
visible and retryable. Capture or AEC failure stops new capture but still
finalizes every durably written range and reports the capture warning.

## Model and Packaging Changes

Remove online Paraformer, offline Paraformer, and standalone punctuation models
from the active runtime path. `StreamingAsr` and the replaceable partial-row
logic no longer initialize in CLI listen or the native serve backend.

The verified production model set becomes:

- Fun-ASR-Nano encoder adaptor, LLM, embedding graph, and tokenizer;
- Silero VAD;
- CAM++;
- existing AEC3 dependency for online conference capture.

The sidecar executable, sherpa-compatible ONNX Runtime, model files, tokenizer,
hashes, version lock, and applicable notices are staged and verified
independently from the primary executable. Startup fails closed if a selected
model or executable does not match the manifest. It never silently activates
Paraformer.

## Testing

Implementation follows test-driven development.

### Capture and AEC regression

- Prove system render processing precedes microphone capture processing for
  every AEC block.
- Preserve duration for adaptive device rates, unequal source chunks, startup
  delays, one-sided completion, and partial tails.
- Verify raw microphone and system samples are never directly mixed for ASR.
- Retain explicit AEC and dropped-frame failures.

### VAD and queue

- Verify 400 ms endpointing, 300 ms leading context, 400 ms trailing context,
  minimum duration, and forced long-speech boundaries.
- Use a fake Nano that blocks for three seconds and prove capture push latency,
  output duration, and later speech are unaffected.
- Verify FIFO ordering, persistent recognizer reuse, duplicate rejection,
  retry-once behavior, sidecar restart, and offset replay.
- Verify file and live input produce the same segment contract.

### Speaker windows

- Verify eight-minute windows and one-minute overlap.
- Verify overlap anchors, centroid-gallery matching, one-to-one assignment, and
  new canonical speaker allocation.
- Verify committed windows never change and only an open window can be revised.
- Verify the final partial window commits without scanning historical audio.
- Verify the default permits more than eight speakers.

### Duration, recovery, and protocol

- Generate multi-hour synthetic sessions and prove there is no duration cap and
  resident memory does not grow linearly with audio duration.
- Verify stop returns after capture/VAD flush without waiting for Nano or CAM++.
- Verify finalization has no deadline and resumes after Core or sidecar restart.
- Verify abort requires an explicit discard flow and ordinary page closure does
  not cancel work.
- Verify only stable text events are emitted and Workbench never starts an
  agent before an explicit user send.

### Workbench drawer

- Verify Live source selection opens the right drawer and ordinary close only
  collapses it.
- Verify the shell recording pill reopens the active or recoverable session
  after navigation and remount.
- Verify listening, recording, capture-stopped, finalizing, completed, failed,
  and aborted states expose only their valid actions.
- Verify stopping does not block Workbench and completing attaches the
  transcript without submitting the composer.
- Verify only the latest stable segment receives the typewriter presentation,
  reduced motion displays it immediately, and accessible text is never partial.
- Verify auto-follow pauses on manual scroll, counts unseen turns, and resumes
  through `回到最新`.
- Verify virtualization bounds rendered rows for a multi-hour transcript.
- Verify speaker updates affect only an open window and visually grouped turns
  remain a projection rather than mutating segment records.
- Verify discard requires confirmation and no re-record or transcript-edit
  affordance is present.

### Real-model acceptance

- Re-run the validated 94-minute Chinese-English recording through the
  production sidecar with zero timestamp regression or dropped segment.
- Run an external-speaker online meeting and verify remote speech remains in
  system audio, is materially reduced in cleaned microphone audio, and appears
  once in the transcript.
- Confirm aggregate Nano processing remains faster than accumulated speech on
  the target Mac after warm-up.
- Inspect speaker continuity across multiple eight-minute boundaries.

## Success Criteria

- Paraformer is not initialized for file or live ASR.
- Capture and AEC never wait for Nano or CAM++.
- The transcript contains only stable Nano text with monotonic timestamps.
- Long meetings have no hard duration or finalization timeout.
- Sidecar/Core restart resumes from durable offsets without duplicated or lost
  segments.
- CAM++ labels remain continuous across eight-minute windows and committed
  windows are immutable.
- Online loudspeaker meetings do not reintroduce duplicate remote speech.
- Workbench shows the transcript generation process and waits for the user's
  explicit prompt/send action before invoking downstream agents.
- Live recording and finalization remain reachable through the right drawer and
  shell recording pill without expanding the launcher page vertically.

## Non-Goals

- True token-level streaming ASR.
- Cloud ASR or a network service.
- Participant-name resolution from meeting platform metadata.
- Reprocessing the complete meeting for one final global speaker clustering
  pass.
- Changing AEC3, capture normalization, or public transcript fields unrelated
  to stable segment and speaker-window events.
