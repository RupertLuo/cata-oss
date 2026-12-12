// Boundary: Workbench Renderer audio cues; owns no state beyond one cached element per sound.

import approvalSoundUrl from "../../assets/sounds/approval-needed.ogg";
import completeSoundUrl from "../../assets/sounds/turn-complete.ogg";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

/**
 * Completion is routine and frequent, so it sits under the conversation. An approval request blocks
 * the run until you answer, so it may be a little louder and more insistent — the two samples differ
 * deliberately in character, not just in volume.
 *
 * See assets/sounds/NOTICE.md for provenance and licence.
 */
const VOLUME = { approval: 0.5, completion: 0.35 } as const;

const cache = new Map<string, HTMLAudioElement>();

function element(url: string, volume: number): HTMLAudioElement | null {
  if (typeof Audio === "undefined") return null;
  const existing = cache.get(url);
  if (existing) return existing;
  const audio = new Audio(url);
  audio.preload = "auto";
  audio.volume = volume;
  // A failed fetch/decode never rejects play() — it only fires `error` here. Report it and drop the
  // element so the next alert retries instead of being permanently mute against a poisoned cache.
  audio.addEventListener("error", () => {
    cache.delete(url);
    // error-policy: best-effort alert audio cannot change the completed or approval-required state
    recordBestEffortFailure(
      "alert-sound.load",
      audio.error ?? new Error("The alert sound could not be loaded."),
    );
    // eslint-disable-next-line no-console
    console.warn("[alert-sound] could not load", url, audio.error?.message ?? audio.error?.code);
  });
  cache.set(url, audio);
  return audio;
}

/**
 * Play one cue. Never throws: autoplay policy, a missing output device, or a codec the host will not
 * decode are all reported to the console rather than interrupting the conversation.
 */
function play(url: string, volume: number): void {
  const audio = element(url, volume);
  if (!audio) return;
  // Rewind only when there is something to rewind. Assigning currentTime before the element has any
  // loaded data throws InvalidStateError — and on the very first alert that is exactly the state, so
  // rewinding unconditionally would throw past the play() call and leave the app silent forever.
  if (audio.readyState > 0 && audio.currentTime > 0) {
    try {
      audio.currentTime = 0;
    } catch (error) {
      // error-policy: best-effort rewinding alert audio cannot change the primary notification state
      recordBestEffortFailure("alert-sound.rewind", error);
      // eslint-disable-next-line no-console
      console.warn("[alert-sound] could not rewind", url, error);
      // A late restart still beats no sound; fall through to play().
    }
  }
  void audio.play().catch((error: unknown) => {
    // error-policy: best-effort audible notification cannot change the authoritative workflow state
    recordBestEffortFailure("alert-sound.play", error);
    // eslint-disable-next-line no-console
    console.warn("[alert-sound] could not play", url, error);
  });
}

/** The agent finished a turn and handed control back. */
export function playCompletionSound(): void {
  play(completeSoundUrl, VOLUME.completion);
}

/** The agent is blocked waiting for the user to approve something. */
export function playApprovalSound(): void {
  play(approvalSoundUrl, VOLUME.approval);
}

/** Test seam: drops the cached elements so a suite can assert construction. */
export function resetAlertSoundsForTest(): void {
  cache.clear();
}
