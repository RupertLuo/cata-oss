# Adaptive Conference Audio Design

## Goal

Make macOS microphone and conference capture preserve real-time duration on devices with arbitrary supported sample rates, while keeping the existing single-transcript and speaker-labeling workflow.

The ASR boundary remains 16 kHz, mono, signed 16-bit PCM. Capture implementations must derive their input format from the active device or sample buffer and must not treat hardware callback frame counts as 16 kHz frame counts.

## Current Failure

`CoreAudioCapture` configures a 16 kHz client format but passes the hardware callback's `inNumberFrames` directly to `AudioUnitRender` and then appends that many samples as 16 kHz PCM. On the current 48 kHz microphone, a 12-second capture therefore produces approximately 36 seconds of PCM. The resulting three-times-slow audio causes VAD fragmentation, recognition errors, and timestamps beyond wall-clock duration.

`ConferenceCapture` also pairs arbitrary microphone and system-audio reads by array index. It has no stable mixing quantum or per-source buffering, and it adds full-scale samples directly, allowing source drift and clipping.

## Chosen Approach

Preserve microphone and system audio as separate, timestamped channels throughout capture and recognition. Use the system channel as the far-end reference for acoustic echo cancellation (AEC), recognize the cleaned microphone and original system channels independently, merge recognition events by timestamp, and run independent CAM++ rolling windows for each source channel.

This follows established multi-channel transcription practice: channels are an internal signal-processing boundary, while speakers are discovered independently from voice embeddings. The external result remains one transcript and does not expose source-channel labels.

## Microphone Capture

1. Query the selected CoreAudio device's active input stream format at startup.
2. Use the reported sample rate rather than assuming 48 kHz or 16 kHz.
3. Configure the AUHAL client side for mono signed 16-bit PCM at the device's native sample rate. AUHAL may perform channel conversion, but it must not perform the final sample-rate conversion implicitly through mismatched callback frame counts.
4. Feed native-rate PCM into a stateful streaming resampler configured for the AEC processing rate.
5. Append only the resampler's output samples and their capture timestamps to the microphone queue.
6. Reject invalid or unsupported device formats with a descriptive error instead of silently falling back to a fixed frequency.

The resampler must retain fractional delay across callbacks so output duration does not depend on callback block boundaries.

## System Audio Capture

1. Read the actual `AudioStreamBasicDescription` from each ScreenCaptureKit sample buffer.
2. Initialize or reinitialize a stateful converter when the source format first appears or legitimately changes.
3. Convert the real input layout and sample rate to the AEC processing format.
4. Preserve conversion state across sample buffers and flush it when capture stops.

The implementation must not assume every sample buffer is interleaved stereo float data solely from total byte length. Unsupported layouts fail with an explicit capture error.

## Conference Synchronization

`ConferenceCapture` owns independent normalized queues for microphone and system audio. Samples carry a monotonic host timestamp derived from their native capture metadata.

- A shared session clock starts when conference capture starts.
- Both streams are reframed into fixed 10 ms AEC blocks.
- Timestamp gaps contribute silence without shifting later audio.
- Timestamp overlap is retained; simultaneous speech is not forced into a single waveform.
- Clock drift is corrected gradually instead of dropping or duplicating arbitrary whole blocks.
- Source completion does not end the conference while the other source still supplies data.
- The conference ends after both sources finish and buffered samples are drained.

The two streams are never mixed before recognition.

## Acoustic Echo Cancellation

External speakers cause the microphone to contain both local speech and a delayed, filtered copy of the system audio. The implementation uses WebRTC Audio Processing Module AEC3:

1. Feed each 10 ms system-audio block to the reverse/render stream as the far-end reference.
2. Feed the timestamp-aligned microphone block to the capture stream.
3. Supply or estimate the render-to-capture delay and compensate for drift between the output and input device clocks.
4. Preserve near-end speech during double-talk and apply residual echo suppression after the adaptive filter.
5. Produce a cleaned microphone stream while leaving the original system stream unchanged.

AEC may bypass itself when no meaningful far-end echo is detected, such as when the user wears headphones. Simple sample subtraction is not an acceptable fallback because speaker, room, delay, and nonlinear distortion change the waveform.

After AEC, both streams are independently converted to 16 kHz mono signed 16-bit PCM for FunASR and CAM++.

## Independent Recognition and Timeline Merge

The cleaned microphone stream and original system stream each have independent streaming ASR/VAD decoder state. Large immutable model weights should be shared where the FunASR runtime permits it; mutable online state must remain per channel.

Final recognition events retain an internal source-channel identifier and timestamps relative to the common session clock. The transcript builder performs a stable timestamp merge. Simultaneous events may overlap. The source identifier is used for selecting audio during speaker embedding extraction but is omitted from public transcript formats.

Failure of one recognition channel must not discard valid final events from the other channel.

## CAM++ Speaker Clustering

The existing CAM++ ONNX model, 192-dimensional embeddings, and cosine-similarity clusterer are retained.

For each eligible ASR segment, speaker labeling extracts PCM from the segment's originating channel rather than a mixed waveform. Microphone and system embeddings are clustered independently so unrelated speakers on different capture paths cannot be merged accidentally. Consequently:

- channel count does not determine speaker count;
- the microphone channel may contain one or multiple in-room speakers;
- the system channel may contain any number of remote speakers;
- microphone labels are `MIC-SPK0`, `MIC-SPK1`, and so on;
- system labels are `SYS-SPK0`, `SYS-SPK1`, and so on.

The maximum speaker count remains configurable. The default increases to 16, and `0` means no explicit maximum; the similarity threshold remains the primary criterion for creating or merging clusters.

## Output and Downstream Behavior

The external behavior remains one transcript:

- one merged sequence of final streaming ASR events;
- the existing transcript JSON, Markdown, and SRT formats;
- speaker labels based on per-source speaker clustering with stable source namespaces;
- the same downstream transcript, summary, and meeting-minutes processing.

No separate source column is required in public reports because the speaker namespace carries it.

## Error Handling

- Invalid device sample rates or channel layouts fail closed with the detected format in the error message.
- Capture queue overflow remains visible through `dropped_frames` and transcript warnings.
- ScreenCaptureKit permission and startup errors remain explicit.
- A failed source is reported, but conference draining must preserve already buffered audio.
- AEC initialization or processing failures are reported explicitly and do not silently switch to naive waveform subtraction.

## Testing

Automated regression tests will be written before production changes.

1. Stateful normalization preserves duration for 44.1, 48, and 96 kHz inputs.
2. Chunked conversion matches one-shot conversion within the existing numeric tolerance.
3. Arbitrary callback block sizes do not accumulate material duration drift.
4. Timestamp synchronization emits aligned 10 ms blocks for unequal source block sizes and startup delays.
5. A missing or finished source does not shift or stop the other source.
6. Synthetic far-end echo is attenuated while independent near-end speech remains intelligible.
7. Independent ASR events merge stably, including overlapping timestamps.
8. CAM++ extracts every segment from its originating channel and clusters embeddings globally rather than by channel.
9. Speaker count is not limited to two; configured maximum and unlimited mode behave as documented.
10. Existing capture, streaming, transcript, and speaker tests continue to pass.

Manual macOS verification will capture a playing video for 12 seconds in microphone-only and conference modes. Excluding model initialization time, each channel's audio duration must remain close to 12 seconds, timestamps must not exceed recorded audio duration, and no capture drops or format errors may be reported. A loudspeaker test must verify that remote speech is strongly reduced in the cleaned microphone channel while remaining present in the system channel.

## Non-Goals

- Separate public transcripts for local and remote audio.
- Resolving remote participant identities from meeting-platform metadata.
- Replacing CAM++ or changing ASR, VAD, and punctuation models.
- Changing the transcript schema or downstream meeting-minutes interface.
