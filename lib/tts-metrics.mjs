/** Convert a mono Float32Array sample count into seconds. */
export function audioDurationSeconds(sampleCount, sampleRate) {
  if (!Number.isFinite(sampleCount) || sampleCount < 0) return 0;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return 0;
  return sampleCount / sampleRate;
}

/** Return the fraction of real time needed to synthesize one second of audio. */
export function realTimeFactor(generationMs, audioSeconds) {
  if (!Number.isFinite(generationMs) || generationMs < 0) return null;
  if (!Number.isFinite(audioSeconds) || audioSeconds <= 0) return null;
  return generationMs / (audioSeconds * 1000);
}

/** Return a whole-number download percentage, clamped to the progress bar. */
export function progressPercent(loaded, total) {
  if (!Number.isFinite(loaded) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)));
}

/**
 * Emit progress only when the displayed percentage changes. This avoids
 * posting one worker message for every small network read.
 */
export function nextProgressPercent(loaded, total, lastPercent) {
  // Small metadata files can finish before the model-weight total is known.
  // Treating those as the whole download briefly reports 100%, then 0% again.
  if (!Number.isFinite(total) || total < 1_000_000) return null;
  const percent = progressPercent(loaded, total);
  return percent === null || percent === lastPercent ? null : percent;
}
