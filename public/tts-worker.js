// Awaaz TTS worker — runs the Kokoro model off the main thread so the page never freezes.
import { KokoroTTS } from "/vendor/kokoro.web.js";
import { nextProgressPercent } from "/vendor/tts-metrics.mjs";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

let tts = null;
let loading = null;
let device = "wasm";
let dtype = "q8";
let initLogged = false;
const files = new Map();
let lastProgressPercent = -1;
let initTimings = { modelLoadMs: 0, warmupMs: 0 };

function reportProgress(event) {
  if (event.status !== "progress" && event.status !== "done") return;
  if (!event.file) return;
  const prev = files.get(event.file) || { loaded: 0, total: 0 };
  const total = event.total || prev.total;
  const loaded = event.status === "done" ? total || prev.loaded : event.loaded || prev.loaded;
  files.set(event.file, { loaded, total });
  let l = 0;
  let t = 0;
  for (const f of files.values()) { l += f.loaded; t += f.total; }
  const percent = nextProgressPercent(l, t, lastProgressPercent);
  if (percent === null) return;
  lastProgressPercent = percent;
  self.postMessage({ type: "progress", loaded: l, total: t });
}

async function loadRuntime(runtimeDevice, runtimeDtype) {
  self.postMessage({ type: "phase", phase: "loading" });
  const loadStartedAt = performance.now();
  const model = await KokoroTTS.from_pretrained(MODEL_ID, {
    dtype: runtimeDtype,
    device: runtimeDevice,
    progress_callback: reportProgress,
  });
  const modelLoadMs = performance.now() - loadStartedAt;
  let warmupMs = 0;
  if (runtimeDevice === "webgpu") {
    // Warm GPU pipelines before the user's first chunk. On WASM, the first real
    // chunk is the useful warm-up; synthesizing a separate word only delays it.
    self.postMessage({ type: "phase", phase: "warmup" });
    const warmupStartedAt = performance.now();
    await model.generate("Hi.", { voice: "af_heart" });
    warmupMs = performance.now() - warmupStartedAt;
  }
  return { model, modelLoadMs, warmupMs };
}

async function init() {
  if (tts) return tts;
  if (!loading) {
    loading = (async () => {
      if (!initLogged) {
        const threads = self.crossOriginIsolated ? navigator.hardwareConcurrency || 1 : 1;
        console.info("[Awaaz] crossOriginIsolated:", Boolean(self.crossOriginIsolated), "wasm threads:", threads);
        initLogged = true;
      }

      let adapter = null;
      try {
        adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
      } catch {
        adapter = null;
      }
      device = adapter ? "webgpu" : "wasm";
      dtype = adapter ? "fp32" : "q8";

      try {
        const runtime = await loadRuntime(device, dtype);
        initTimings = { modelLoadMs: runtime.modelLoadMs, warmupMs: runtime.warmupMs };
        return runtime.model;
      } catch (err) {
        if (device !== "webgpu") throw err;
        console.warn("[Awaaz] WebGPU model loading failed; falling back to WASM.", err);
        device = "wasm";
        dtype = "q8";
        const runtime = await loadRuntime(device, dtype);
        initTimings = { modelLoadMs: runtime.modelLoadMs, warmupMs: runtime.warmupMs };
        return runtime.model;
      }
    })();
  }
  tts = await loading;
  return tts;
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === "init") {
    try {
      await init();
      self.postMessage({ type: "ready", device, ...initTimings });
    } catch (err) {
      loading = null;
      self.postMessage({ type: "error", message: String(err && err.message ? err.message : err) });
    }
    return;
  }

  if (msg.type === "generate") {
    let generationStartedAt = 0;
    try {
      const model = await init();
      generationStartedAt = performance.now();
      const result = await model.generate(msg.text, { voice: msg.voice, speed: msg.speed });
      const generationMs = performance.now() - generationStartedAt;
      const audio = result.audio; // Float32Array
      self.postMessage(
        { type: "audio", id: msg.id, audio, sampleRate: result.sampling_rate, generationMs },
        [audio.buffer],
      );
    } catch (err) {
      const generationMs = generationStartedAt ? performance.now() - generationStartedAt : 0;
      self.postMessage({ type: "gen-error", id: msg.id, message: String(err && err.message ? err.message : err), generationMs });
    }
  }
};
