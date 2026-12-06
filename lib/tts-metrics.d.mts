export function audioDurationSeconds(sampleCount: number, sampleRate: number): number;
export function realTimeFactor(generationMs: number, audioSeconds: number): number | null;
export function progressPercent(loaded: number, total: number): number | null;
export function nextProgressPercent(loaded: number, total: number, lastPercent: number): number | null;
