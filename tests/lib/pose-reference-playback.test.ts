import { describe, expect, it, vi } from 'vitest';
import { clampReferenceSeek, playRecoveredVideo } from '../../src/lib/pose/reference-playback';

describe('admin reference playback bounds', () => {
  it('keeps exact milliseconds inside the reference', () => {
    expect(clampReferenceSeek(80123, 120000, 435)).toBe(80123);
  });
  it('clamps backward and forward seeks to the reference', () => {
    expect(clampReferenceSeek(-4875, 120000, 435)).toBe(0);
    expect(clampReferenceSeek(124875, 120000, 435)).toBe(120000);
  });
  it('does not seek beyond a shorter actual video', () => {
    expect(clampReferenceSeek(120000, 120000, 90.125)).toBe(90125);
  });
  it.each([NaN, Infinity])('uses reference bounds before finite metadata (%s)', (duration) => {
    expect(clampReferenceSeek(125000, 120000, duration)).toBe(120000);
  });
  it.each([NaN, Infinity, -Infinity])('handles invalid player positions (%s)', (time) => {
    expect(clampReferenceSeek(time, 120000, 435)).toBe(0);
  });
  it('handles unavailable or empty reference duration', () => {
    expect(clampReferenceSeek(5000, NaN, 435)).toBe(0);
    expect(clampReferenceSeek(5000, 0, 435)).toBe(0);
  });
});

describe('resume playback after automatic pause', () => {
  it('preserves trainer audio when the browser allows audible playback', async () => {
    const video = { muted: false, play: vi.fn().mockResolvedValue(undefined) };
    await expect(playRecoveredVideo(video, () => true)).resolves.toBe('playing');
    expect(video.play).toHaveBeenCalledOnce();
    expect(video.muted).toBe(false);
  });

  it('retries muted without a click when audible autoplay is blocked', async () => {
    const video = { muted: false, play: vi.fn().mockRejectedValueOnce(new DOMException('Gesture required', 'NotAllowedError'))
      .mockImplementation(async () => { expect(video.muted).toBe(true); }) };
    await expect(playRecoveredVideo(video, () => true)).resolves.toBe('muted');
    expect(video.play).toHaveBeenCalledTimes(2);
  });

  it('does not change the sound when the training session was cancelled', async () => {
    const video = { muted: false, play: vi.fn().mockRejectedValue(new DOMException('Gesture required', 'NotAllowedError')) };
    const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(playRecoveredVideo(video, isCurrent)).resolves.toBe('cancelled');
    expect(video.play).toHaveBeenCalledOnce();
    expect(video.muted).toBe(false);
  });

  it('restores audio when muted playback also fails and leaves the explicit play control available', async () => {
    const failure = new DOMException('Gesture required', 'NotAllowedError');
    const video = { muted: false, play: vi.fn().mockRejectedValue(failure) };
    await expect(playRecoveredVideo(video, () => true)).rejects.toBe(failure);
    expect(video.play).toHaveBeenCalledTimes(2);
    expect(video.muted).toBe(false);
  });
});
