import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { playApprovalSound, playCompletionSound, resetAlertSoundsForTest } from "./alert-sounds";

class AudioStub {
  static instances: AudioStub[] = [];
  currentTime = 0;
  error: MediaError | null = null;
  preload = "";
  readyState = 0;
  volume = 1;
  play = vi.fn(() => Promise.resolve());
  addEventListener = vi.fn();

  constructor(public src: string) {
    AudioStub.instances.push(this);
  }
}

beforeEach(() => {
  AudioStub.instances = [];
  resetAlertSoundsForTest();
  vi.stubGlobal("Audio", AudioStub);
  vi.stubGlobal("catalystDesktop", {
    diagnostics: { record: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("alert sounds", () => {
  it("plays on the very first call, before the element has loaded any data", () => {
    // Regression: assigning currentTime at readyState 0 throws InvalidStateError. Doing that inside
    // the same try as play() swallowed the throw AND skipped play(), so the first alert — the one
    // that matters — was always silent.
    playCompletionSound();

    expect(AudioStub.instances).toHaveLength(1);
    expect(AudioStub.instances[0].readyState).toBe(0);
    expect(AudioStub.instances[0].play).toHaveBeenCalledTimes(1);
  });

  it("rewinds a element that is already mid-playback instead of layering copies", () => {
    playCompletionSound();
    const audio = AudioStub.instances[0];
    audio.readyState = 4;
    audio.currentTime = 0.4;

    playCompletionSound();

    expect(AudioStub.instances).toHaveLength(1);
    expect(audio.currentTime).toBe(0);
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it("keeps the two cues on separate elements and separate volumes", () => {
    playCompletionSound();
    playApprovalSound();

    expect(AudioStub.instances).toHaveLength(2);
    expect(AudioStub.instances[0].src).not.toBe(AudioStub.instances[1].src);
    // The blocking cue is the louder one.
    expect(AudioStub.instances[1].volume).toBeGreaterThan(AudioStub.instances[0].volume);
  });

  it("reports a rejected play instead of failing silently", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    playCompletionSound();
    AudioStub.instances[0].play.mockRejectedValueOnce(new Error("NotAllowedError"));
    playCompletionSound();
    await Promise.resolve();

    expect(warn).toHaveBeenCalledWith(
      "[alert-sound] could not play",
      expect.any(String),
      expect.any(Error),
    );
    expect(window.catalystDesktop.diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "renderer_failure",
        level: "warn",
        operation: "alert-sound.play",
        source: "renderer",
      }),
    );
  });
});
