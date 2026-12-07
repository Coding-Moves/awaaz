// Playback engine: plays chunks one after another and pre-generates the next ones
// in the background, so there is no waiting between sentences.

import { speakable } from "./text";
import { audioDurationSeconds, progressPercent, realTimeFactor } from "./tts-metrics.mjs";

export type EngineKind = "kokoro" | "browser";
export type ModelStatus = "idle" | "loading" | "ready" | "error";
export type ModelDevice = "webgpu" | "wasm";
export type ModelPhase = "loading" | "warmup";

export type TtsMetric =
  | { event: "model-init-start" }
  | { event: "model-progress"; loaded: number; total: number; percent: number }
  | { event: "model-ready"; device: ModelDevice; startupMs: number; modelLoadMs: number; warmupMs: number }
  | { event: "play-requested" }
  | { event: "generation-start"; index: number; textLength: number; cachedChunks: number; bufferedAudioSeconds: number }
  | { event: "generation-complete"; index: number; textLength: number; requestMs: number; generationMs: number; audioSeconds: number; rtf: number | null; cachedChunks: number; bufferedAudioSeconds: number }
  | { event: "generation-error"; index: number; requestMs: number; generationMs: number }
  | { event: "first-audio-start"; index: number; timeToFirstAudioMs: number }
  | { event: "buffering-start"; index: number; interruptions: number; cachedChunks: number; bufferedAudioSeconds: number }
  | { event: "buffering-end"; index: number; waitedMs: number }
  | { event: "buffering-paused"; index: number; waitedMs: number }
  | { event: "playback-gap"; index: number; gapMs: number; interruptions: number }
  | { event: "playback-start"; index: number; audioSeconds: number; cachedChunks: number; bufferedAudioSeconds: number };

export type PlayerEvents = {
  onIndex: (index: number) => void;
  onPlaying: (playing: boolean) => void;
  onBuffering: (buffering: boolean) => void;
  onModel: (status: ModelStatus, progress: number, error?: string, device?: ModelDevice, phase?: ModelPhase) => void;
  onFinished: () => void;
  onChunkError: (message: string) => void;
  onMetric?: (metric: TtsMetric) => void;
};

const PREFETCH = 4; // how many chunks ahead to prepare

type WorkerReply =
  | { type: "progress"; loaded: number; total: number }
  | { type: "phase"; phase: ModelPhase }
  | { type: "ready"; device: ModelDevice; modelLoadMs: number; warmupMs: number }
  | { type: "error"; message: string }
  | { type: "audio"; id: number; audio: Float32Array; sampleRate: number; generationMs: number }
  | { type: "gen-error"; id: number; message: string; generationMs: number };

export class Player {
  private texts: string[] = [];
  private index = 0;
  private playing = false;

  engine: EngineKind = "kokoro";
  voice = "af_heart";
  browserVoice = "";
  speed = 1;

  // kokoro state
  private worker: Worker | null = null;
  private modelStatus: ModelStatus = "idle";
  private ctx: AudioContext | null = null;
  private cache = new Map<number, AudioBuffer>();
  private inflight: { reqId: number; index: number; epoch: number; startedAt: number; textLength: number } | null = null;
  private failed = new Set<number>();
  private epoch = 0;
  private reqCounter = 0;
  private source: AudioBufferSourceNode | null = null;
  private waitingFor: number | null = null;
  private modelStartedAt = 0;
  private playbackRequestedAt: number | null = null;
  private bufferingStartedAt: number | null = null;
  private lastChunkEndedAt: number | null = null;
  private interruptions = 0;
  private hasStartedAudio = false;
  private prefetchAhead = PREFETCH;

  // browser state
  private utterance: SpeechSynthesisUtterance | null = null;

  constructor(private ev: PlayerEvents) {}

  /* ---------- setup ---------- */

  loadModel() {
    if (this.worker || typeof window === "undefined") return;
    this.modelStartedAt = performance.now();
    this.metric({ event: "model-init-start" });
    this.modelStatus = "loading";
    this.ev.onModel("loading", 0);
    try {
      this.worker = new Worker("/tts-worker.js", { type: "module" });
    } catch (err) {
      this.failModel(String(err));
      return;
    }
    this.worker.onmessage = (e: MessageEvent<WorkerReply>) => this.onWorker(e.data);
    this.worker.onerror = (e) => this.failModel(e.message || "Voice model failed to start.");
    this.worker.postMessage({ type: "init" });
  }

  get model() {
    return this.modelStatus;
  }

  private failModel(message: string) {
    this.modelStatus = "error";
    this.worker?.terminate();
    this.worker = null;
    this.inflight = null;
    this.waitingFor = null;
    this.bufferingStartedAt = null;
    this.ev.onBuffering(false);
    this.ev.onModel("error", 0, message);
  }

  retryModel() {
    this.worker?.terminate();
    this.worker = null;
    this.inflight = null;
    this.waitingFor = null;
    this.bufferingStartedAt = null;
    this.loadModel();
  }

  setTexts(texts: string[], startAt = 0) {
    const nextIndex = Math.min(Math.max(0, startAt), Math.max(0, texts.length - 1));
    const unchanged = this.hasSameTexts(texts) && nextIndex === this.index;
    this.stopOutput();
    this.texts = texts;
    if (!unchanged) this.clearCache();
    this.index = nextIndex;
    this.prefetchAhead = PREFETCH;
    this.setPlaying(false);
    this.ev.onIndex(this.index);
    // Start the first sentence while the reader is opening, not after Play.
    // pump() is a no-op until a worker exists and safely waits behind old work.
    this.pump();
  }

  prefetchTexts(texts: string[]) {
    if (!texts.length || this.engine !== "kokoro" || this.playing) return;
    if (!this.hasSameTexts(texts)) {
      this.texts = texts;
      this.clearCache();
    }
    this.index = 0;
    this.prefetchAhead = 0;
    this.ev.onIndex(0);
    this.pump();
  }

  get current() {
    return this.index;
  }

  get isPlaying() {
    return this.playing;
  }

  /* ---------- controls ---------- */

  async play() {
    if (!this.texts.length) return;
    this.setPlaying(true);
    if (this.engine === "kokoro") {
      const requestedAt = performance.now();
      this.ensureContext();
      if (this.ctx!.state === "suspended") await this.ctx!.resume();
      if (this.source) return; // was paused mid-chunk; context resume continues it
      this.playbackRequestedAt = requestedAt;
      this.metric({ event: "play-requested" });
      if (this.modelStatus === "idle") this.loadModel();
    }
    this.playChunk(this.index);
  }

  pause() {
    this.setPlaying(false);
    if (this.engine === "kokoro") {
      void this.ctx?.suspend();
    } else {
      // Browser pause/resume is unreliable; restart the current sentence on resume instead.
      this.cancelUtterance();
    }
    if (this.bufferingStartedAt !== null) {
      if (this.waitingFor !== null) {
        this.metric({
          event: "buffering-paused",
          index: this.waitingFor,
          waitedMs: performance.now() - this.bufferingStartedAt,
        });
      }
      this.bufferingStartedAt = null;
    }
    this.ev.onBuffering(false);
    this.waitingFor = null;
  }

  toggle() {
    if (this.playing) this.pause();
    else void this.play();
  }

  seek(index: number) {
    if (!this.texts.length) return;
    const i = Math.min(Math.max(0, index), this.texts.length - 1);
    this.stopOutput();
    this.index = i;
    this.ev.onIndex(i);
    if (this.playing) this.playChunk(i);
    else if (this.engine === "kokoro") this.pump();
  }

  next() {
    this.seek(this.index + 1);
  }

  prev() {
    this.seek(this.index - 1);
  }

  setVoice(voice: string) {
    if (voice === this.voice) return;
    this.voice = voice;
    this.settingsChanged();
  }

  setBrowserVoice(name: string) {
    this.browserVoice = name;
    if (this.engine === "browser") this.settingsChanged();
  }

  setSpeed(speed: number) {
    if (speed === this.speed) return;
    this.speed = speed;
    this.settingsChanged();
  }

  setEngine(engine: EngineKind) {
    if (engine === this.engine) return;
    const wasPlaying = this.playing;
    this.stopOutput();
    this.engine = engine;
    this.clearCache();
    if (engine === "kokoro" && this.modelStatus === "idle") this.loadModel();
    if (wasPlaying) void this.play();
  }

  destroy() {
    this.stopOutput();
    this.worker?.terminate();
    this.worker = null;
    void this.ctx?.close();
    this.ctx = null;
  }

  /* ---------- internals ---------- */

  private setPlaying(p: boolean) {
    this.playing = p;
    this.ev.onPlaying(p);
  }

  private hasSameTexts(texts: string[]) {
    return this.texts.length === texts.length && this.texts.every((text, index) => text === texts[index]);
  }

  private settingsChanged() {
    // Generated audio no longer matches the new voice/speed: regenerate from the current sentence.
    this.clearCache();
    if (this.playing) {
      this.stopOutput();
      this.playChunk(this.index);
    } else {
      this.stopOutput();
      if (this.engine === "kokoro") this.pump();
    }
  }

  private clearCache() {
    this.epoch++;
    this.cache.clear();
    this.failed.clear();
    // A Worker inference can't be canceled. Keep tracking it so pump() waits
    // for its stale result before sending a request for the new text/settings.
  }

  private stopOutput() {
    if (this.source) {
      const s = this.source;
      this.source = null; // set first so onended is ignored
      try { s.stop(); } catch { /* already stopped */ }
      s.disconnect();
    }
    this.cancelUtterance();
    this.waitingFor = null;
    this.bufferingStartedAt = null;
    this.playbackRequestedAt = null;
    this.lastChunkEndedAt = null;
    this.interruptions = 0;
    this.hasStartedAudio = false;
    this.ev.onBuffering(false);
  }

  private metric(metric: TtsMetric) {
    this.ev.onMetric?.(metric);
  }

  private bufferSnapshot() {
    const buffers = [...this.cache.entries()].filter(([index]) => index >= this.index);
    return {
      cachedChunks: buffers.length,
      bufferedAudioSeconds: buffers.reduce((seconds, [, buffer]) => seconds + buffer.duration, 0),
    };
  }

  private cancelUtterance() {
    if (typeof speechSynthesis === "undefined") return;
    this.utterance = null;
    speechSynthesis.cancel();
  }

  private ensureContext() {
    if (!this.ctx) this.ctx = new AudioContext();
  }

  private playChunk(i: number) {
    if (i >= this.texts.length) {
      this.setPlaying(false);
      this.ev.onFinished();
      return;
    }
    this.index = i;
    this.ev.onIndex(i);
    if (this.engine === "browser") this.speakBrowser(i);
    else this.playKokoro(i);
  }

  private advance() {
    if (!this.playing) return;
    this.playChunk(this.index + 1);
  }

  /* kokoro */

  private playKokoro(i: number) {
    if (this.failed.has(i)) {
      // Skip a sentence the model couldn't read rather than getting stuck.
      this.ev.onChunkError(`Skipped a sentence the voice couldn't read.`);
      this.advance();
      return;
    }
    const buffer = this.cache.get(i);
    if (!buffer || !this.ctx) {
      if (this.playing && this.waitingFor !== i) {
        this.bufferingStartedAt = performance.now();
        if (this.hasStartedAudio) this.interruptions++;
        this.metric({ event: "buffering-start", index: i, interruptions: this.interruptions, ...this.bufferSnapshot() });
      }
      this.waitingFor = i;
      this.ev.onBuffering(true);
      this.pump();
      return;
    }
    if (this.waitingFor === i && this.bufferingStartedAt !== null) {
      this.metric({ event: "buffering-end", index: i, waitedMs: performance.now() - this.bufferingStartedAt });
      this.bufferingStartedAt = null;
    }
    this.waitingFor = null;
    this.ev.onBuffering(false);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);
    src.onended = () => {
      if (this.source !== src) return;
      this.source = null;
      this.lastChunkEndedAt = performance.now();
      src.disconnect();
      this.advance();
    };
    this.source = src;
    src.start();
    this.hasStartedAudio = true;
    const startedAt = performance.now();
    if (this.playbackRequestedAt !== null) {
      this.metric({ event: "first-audio-start", index: i, timeToFirstAudioMs: startedAt - this.playbackRequestedAt });
      this.playbackRequestedAt = null;
    }
    if (this.lastChunkEndedAt !== null) {
      const gapMs = Math.max(0, startedAt - this.lastChunkEndedAt);
      this.metric({ event: "playback-gap", index: i, gapMs, interruptions: this.interruptions });
    }
    this.metric({ event: "playback-start", index: i, audioSeconds: buffer.duration, ...this.bufferSnapshot() });
    this.prune();
    this.pump();
  }

  /** Ask the worker for the next missing chunk (one request at a time keeps seeks responsive). */
  private pump() {
    if (this.engine !== "kokoro" || !this.worker || this.modelStatus === "error") return;
    if (this.inflight) return;
    const start = this.waitingFor ?? this.index;
    for (let i = start; i < Math.min(this.texts.length, this.index + 1 + this.prefetchAhead); i++) {
      if (this.cache.has(i) || this.failed.has(i)) continue;
      const text = speakable(this.texts[i]);
      if (!text) {
        this.failed.add(i);
        continue;
      }
      const reqId = ++this.reqCounter;
      const startedAt = performance.now();
      this.inflight = { reqId, index: i, epoch: this.epoch, startedAt, textLength: text.length };
      this.metric({ event: "generation-start", index: i, textLength: text.length, ...this.bufferSnapshot() });
      this.worker.postMessage({ type: "generate", id: reqId, text, voice: this.voice, speed: this.speed });
      return;
    }
  }

  private prune() {
    for (const k of this.cache.keys()) {
      if (k < this.index - 1 || k > this.index + PREFETCH + 2) this.cache.delete(k);
    }
  }

  private onWorker(msg: WorkerReply) {
    switch (msg.type) {
      case "progress": {
        const pct = Math.min(99, progressPercent(msg.loaded, msg.total) ?? 0);
        this.metric({ event: "model-progress", loaded: msg.loaded, total: msg.total, percent: pct });
        this.ev.onModel("loading", pct);
        return;
      }
      case "phase":
        this.ev.onModel("loading", msg.phase === "warmup" ? 100 : 0, undefined, undefined, msg.phase);
        return;
      case "ready":
        this.modelStatus = "ready";
        this.metric({
          event: "model-ready",
          device: msg.device,
          startupMs: this.modelStartedAt ? performance.now() - this.modelStartedAt : 0,
          modelLoadMs: msg.modelLoadMs,
          warmupMs: msg.warmupMs,
        });
        this.ev.onModel("ready", 100, undefined, msg.device);
        this.pump();
        return;
      case "error":
        this.failModel(msg.message);
        return;
      case "audio":
      case "gen-error": {
        const req = this.inflight;
        if (!req || req.reqId !== msg.id) return; // stale reply
        this.inflight = null;
        if (req.epoch === this.epoch) {
          if (msg.type === "audio") {
            this.ensureContext();
            const buf = this.ctx!.createBuffer(1, msg.audio.length, msg.sampleRate);
            buf.copyToChannel(new Float32Array(msg.audio), 0);
            this.cache.set(req.index, buf);
            const audioSeconds = audioDurationSeconds(msg.audio.length, msg.sampleRate);
            const requestMs = performance.now() - req.startedAt;
            const { cachedChunks, bufferedAudioSeconds } = this.bufferSnapshot();
            this.metric({
              event: "generation-complete",
              index: req.index,
              textLength: req.textLength,
              requestMs,
              generationMs: msg.generationMs,
              audioSeconds,
              rtf: realTimeFactor(msg.generationMs, audioSeconds),
              cachedChunks,
              bufferedAudioSeconds,
            });
          } else {
            this.failed.add(req.index);
            this.metric({
              event: "generation-error",
              index: req.index,
              requestMs: performance.now() - req.startedAt,
              generationMs: msg.generationMs,
            });
          }
          if (this.playing && this.waitingFor === req.index) this.playKokoro(req.index);
        }
        this.pump();
        return;
      }
    }
  }

  /* browser speech */

  private speakBrowser(i: number) {
    if (typeof speechSynthesis === "undefined") {
      this.ev.onChunkError("This browser has no built-in speech.");
      this.setPlaying(false);
      return;
    }
    this.cancelUtterance();
    const u = new SpeechSynthesisUtterance(speakable(this.texts[i]));
    u.rate = this.speed;
    const v = speechSynthesis.getVoices().find((x) => x.name === this.browserVoice);
    if (v) { u.voice = v; u.lang = v.lang; }
    u.onend = () => { if (this.utterance === u) { this.utterance = null; this.advance(); } };
    u.onerror = (e) => {
      if (this.utterance !== u) return;
      this.utterance = null;
      if (e.error === "interrupted" || e.error === "canceled") return;
      // Don't race through the whole book on repeated errors — stop and tell the user.
      this.setPlaying(false);
      this.ev.onChunkError("Your browser couldn't speak this sentence. Try another voice, or press play to retry.");
    };
    this.utterance = u;
    speechSynthesis.speak(u);
  }
}
