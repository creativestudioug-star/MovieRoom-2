import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_BOOST_DEFAULT,
  AUDIO_BOOST_LEVELS,
  AUDIO_BOOST_MAX,
  AUDIO_BOOST_MIN,
  cycleAudioBoost,
  disposeVideoAudioBoost,
  formatAudioBoostPercent,
  getMediaOriginKey,
  isCorsOriginBlocked,
  isKnownCorsSafeMediaUrl,
  isWebAudioBoostAttached,
  markCorsOriginBlocked,
  normalizeAudioBoost,
  readAudioBoost,
  resetBlockedCorsOriginsForTests,
  setAudioBoost,
  syncVideoAudioBoost,
} from "@/lib/audio-boost";

function makeFakeAudioContext(initialState: AudioContextState = "running") {
  const gainParam = { setTargetAtTime: vi.fn() };
  const thresholdParam = { setTargetAtTime: vi.fn() };
  const kneeParam = { setTargetAtTime: vi.fn() };
  const ratioParam = { setTargetAtTime: vi.fn() };
  const attackParam = { setTargetAtTime: vi.fn() };
  const releaseParam = { setTargetAtTime: vi.fn() };

  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const gain = { gain: gainParam, connect: vi.fn(), disconnect: vi.fn() };
  const compressor = {
    threshold: thresholdParam,
    knee: kneeParam,
    ratio: ratioParam,
    attack: attackParam,
    release: releaseParam,
    connect: vi.fn(),
    disconnect: vi.fn(),
  };

  const ctx = {
    state: initialState,
    currentTime: 0,
    destination: {},
    resume: vi.fn(async () => {
      return undefined;
    }),
    close: vi.fn(async () => {
      ctx.state = "closed";
    }),
    createMediaElementSource: vi.fn(() => source),
    createGain: vi.fn(() => gain),
    createDynamicsCompressor: vi.fn(() => compressor),
  };

  return {
    ctx,
    source,
    gain,
    compressor,
    gainParam,
    thresholdParam,
    kneeParam,
    ratioParam,
  };
}

describe("audio-boost", () => {
  const originalAudioContext = (window as unknown as { AudioContext?: unknown }).AudioContext;

  beforeEach(() => {
    window.localStorage.clear();
    resetBlockedCorsOriginsForTests();
  });

  afterEach(() => {
    (window as unknown as { AudioContext?: unknown }).AudioContext = originalAudioContext;
    vi.restoreAllMocks();
  });

  it("normalizes and formats boost levels within [1, 3]", () => {
    expect(AUDIO_BOOST_MIN).toBe(1);
    expect(AUDIO_BOOST_MAX).toBe(3);
    expect(AUDIO_BOOST_DEFAULT).toBe(1.5);
    expect(normalizeAudioBoost(0.2)).toBe(1);
    expect(normalizeAudioBoost(99)).toBe(3);
    expect(normalizeAudioBoost("1.9")).toBe(2);
    expect(normalizeAudioBoost("bad")).toBe(AUDIO_BOOST_DEFAULT);
    expect(formatAudioBoostPercent(1.5)).toBe("150%");
    expect(formatAudioBoostPercent(3)).toBe("300%");
  });

  it("persists boost in localStorage and cycles through all presets", () => {
    expect(readAudioBoost()).toBe(AUDIO_BOOST_DEFAULT);
    setAudioBoost(2.5);
    expect(readAudioBoost()).toBe(2.5);
    expect(cycleAudioBoost(AUDIO_BOOST_LEVELS[AUDIO_BOOST_LEVELS.length - 1])).toBe(1);
    expect(readAudioBoost()).toBe(1);
  });

  it("classifies known CORS-safe origins and tracks session-blocked origins", () => {
    expect(isKnownCorsSafeMediaUrl("https://stream.yocinema.dpdns.org/movie.mp4")).toBe(true);
    expect(isKnownCorsSafeMediaUrl("blob:https://example.com/1234")).toBe(true);
    expect(isKnownCorsSafeMediaUrl("/local/video.mp4")).toBe(true);
    expect(isKnownCorsSafeMediaUrl("https://unverified-cdn.example.com/movie.mp4")).toBe(false);

    const origin = getMediaOriginKey("https://unverified-cdn.example.com/movie.mp4");
    expect(origin).toBe("https://unverified-cdn.example.com");
    expect(isCorsOriginBlocked(origin)).toBe(false);
    markCorsOriginBlocked(origin);
    expect(isCorsOriginBlocked(origin)).toBe(true);
  });

  it("refuses to hijack a <video> element when AudioContext remains suspended (iOS safeguard)", async () => {
    const fake = makeFakeAudioContext("suspended");
    (window as unknown as { AudioContext: unknown }).AudioContext = vi.fn(
      function MockAudioContext() {
        return fake.ctx;
      },
    );

    const video = document.createElement("video");
    const ok = await syncVideoAudioBoost(video, 1.5, { canUseWebAudio: true });

    expect(ok).toBe(false);
    expect(fake.ctx.resume).toHaveBeenCalledTimes(1);
    expect(fake.ctx.createMediaElementSource).not.toHaveBeenCalled();
    expect(fake.ctx.close).toHaveBeenCalledTimes(1);
    expect(isWebAudioBoostAttached(video)).toBe(false);
  });

  it("does not attach Web Audio when canUseWebAudio is false", async () => {
    const fake = makeFakeAudioContext("running");
    (window as unknown as { AudioContext: unknown }).AudioContext = vi.fn(
      function MockAudioContext() {
        return fake.ctx;
      },
    );

    const video = document.createElement("video");
    const ok = await syncVideoAudioBoost(video, 2, { canUseWebAudio: false });

    expect(ok).toBe(false);
    expect(fake.ctx.createMediaElementSource).not.toHaveBeenCalled();
    expect(isWebAudioBoostAttached(video)).toBe(false);
  });

  it("attaches gain + soft limiter when running and cleans up on dispose", async () => {
    const fake = makeFakeAudioContext("running");
    (window as unknown as { AudioContext: unknown }).AudioContext = vi.fn(
      function MockAudioContext() {
        return fake.ctx;
      },
    );

    const video = document.createElement("video");
    const attached = await syncVideoAudioBoost(video, 2, { canUseWebAudio: true });
    expect(attached).toBe(true);
    expect(isWebAudioBoostAttached(video)).toBe(true);
    expect(fake.source.connect).toHaveBeenCalledWith(fake.gain);
    expect(fake.gain.connect).toHaveBeenCalledWith(fake.compressor);
    expect(fake.compressor.connect).toHaveBeenCalledWith(fake.ctx.destination);
    expect(fake.gainParam.setTargetAtTime).toHaveBeenLastCalledWith(2, 0, 0.02);
    expect(fake.ratioParam.setTargetAtTime).toHaveBeenLastCalledWith(6, 0, 0.02);

    // Switching to 100% configures unity passthrough without tearing down the attached graph
    await syncVideoAudioBoost(video, 1, { canUseWebAudio: true });
    expect(fake.gainParam.setTargetAtTime).toHaveBeenLastCalledWith(1, 0, 0.02);
    expect(fake.ratioParam.setTargetAtTime).toHaveBeenLastCalledWith(1, 0, 0.02);

    disposeVideoAudioBoost(video);
    expect(isWebAudioBoostAttached(video)).toBe(false);
    expect(fake.source.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.gain.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.compressor.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.ctx.close).toHaveBeenCalledTimes(1);
  });
});
