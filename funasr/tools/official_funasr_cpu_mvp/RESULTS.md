# GGUF CPU MVP Results

Date: 2026-07-16

Input: `新录音 50(1).m4a` (94m 27.2s), normalized to 16 kHz mono PCM16.

## Full-file native VAD run

- Runtime: `runtime-llamacpp-v0.1.4`, macOS ARM64
- Encoder: f16
- Decoder: Q5_K_M
- VAD: native FSMN-VAD
- VAD segments: 1,454
- Inference time: 1,069.4s (17m 49.4s)
- Speed: 5.30x realtime (RTF 0.189)
- Peak RSS reported for the child process: 2.83 GB
- Exit status: success
- Output: 95,664 bytes, one line, no timestamps

Compared with the earlier Nano transcript (432 timestamped rows), the native
VAD result is less coherent. It contains foreign-language/control artifacts,
short-context substitutions, repeated phrases, and no usable time alignment.
The VAD emitted 1,454 segments over 5,667 seconds, so the average speech segment
cannot exceed 3.9 seconds. That is insufficient context for this meeting.

## Segmentation isolation run

The same GGUF model transcribed the first five minutes using fixed 15-second
windows instead of native VAD:

- Inference time: 42.0s (7.14x realtime)
- Output: 5,163 bytes versus 5,241 bytes from the earlier Nano transcript
- Foreign-language/control artifacts in the sample: none

The 15-second result is materially more coherent than the native-VAD result.
This shows that over-segmentation, rather than GGUF quantization alone, is the
main regression. The earlier unquantized Nano transcript still looks better on
proper nouns and several mixed Chinese/English technical terms.

## Decision

Do not use the GGUF CLI's raw native-VAD output as the formal meeting transcript.
For production, preserve longer ASR context while retaining silence-aware cuts:

1. detect silence/VAD boundaries;
2. pack adjacent speech into approximately 20-30 second decoding windows;
3. decode each window with the selected Nano runtime;
4. restore absolute timestamps from window offsets;
5. run CAM++ and punctuation as independent stages;
6. merge microphone and system tracks by absolute time.

GGUF remains a viable deployment runtime because it is fast, compact, stable on
a 94-minute file, and has bounded memory. Its native segmentation/output layer
needs to be replaced for Catalyst.
