# Awaaz TTS architecture and performance findings

This note records a source review, a local browser measurement, and the design choices for improving continuous playback. Measurements below describe one isolated Chromium run on the machine used for this investigation; they are not a cross-device benchmark or a promise about production users.

## Current architecture

```mermaid
flowchart LR
  UI[Reader UI] --> TEXT[prepareText: sentences and short chunks]
  TEXT --> PLAYER[Player: one request at a time, cache four chunks ahead]
  PLAYER --> WORKER[Web Worker]
  WORKER --> KOKORO[Kokoro-82M via kokoro-js / Transformers.js]
  KOKORO --> AUDIO[Float32 audio buffers]
  AUDIO --> PLAYER
  PLAYER --> OUTPUT[AudioContext playback]
  PLAYER -. model unavailable .-> SPEECH[Browser SpeechSynthesis]
  STORAGE[(IndexedDB: books and positions)] --- UI
```

There is no application API or TTS backend in this repository. The Next.js app serves the reader and static assets. `components/Reader.tsx` extracts or accepts text, calls `prepareText`, saves books/positions in IndexedDB, and starts loading the model when the text area is focused or a file is selected. Voice and speed preferences use local storage.

`onnxruntime-node` is present transitively through `kokoro-js` / Transformers.js, but the app's TTS worker imports the browser build and runs WebGPU/WASM in the user's browser; it does not execute Node's native ONNX runtime on Vercel. The PR preview exposed that a clean Linux install tries to fetch the optional ONNX CUDA execution-provider archive and fails when the upstream asset is unavailable. The repository's [Vercel install command](https://vercel.com/docs/project-configuration/vercel-json#installcommand) sets ONNX Runtime's documented `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` flag for this unused Node CUDA provider. This leaves browser WebGPU/WASM behavior unchanged and prevents a deployment-time download of server GPU libraries Awaaz does not use.

`lib/text.ts` currently has `MAX_CHARS = 280`, `MIN_CHARS = 30`, and `FIRST_CHUNK_MAX = 100`. It groups short sentences, preserves paragraph IDs, limits the initial chunk, and splits long sentences. `lib/player.ts` allows one in-flight generation request so a seek does not queue an arbitrary number of old requests. It caches `AudioBuffer`s and asks for up to four chunks ahead. A `Worker` runs `public/tts-worker.js`; the main thread plays complete generated chunks with `AudioBufferSourceNode`.

The worker loads `onnx-community/Kokoro-82M-v1.0-ONNX`, requests WebGPU when an adapter is available (`fp32`), and otherwise uses WASM (`q8`). It warms the WebGPU pipeline with “Hi.” before reporting ready. The WASM path skips that synthetic inference so its first Kokoro generation can be the reader's requested sentence. If WebGPU fails during model loading or warm-up, the worker retries with WASM. If a later `model.generate()` call fails, the current code reports that chunk as failed; it does not reinitialize Kokoro on WASM. Model initialization failure switches the UI to the browser voice. The worker cannot interrupt a `model.generate()` already in progress; seeking invalidates its result and queues the new request behind the worker's current inference.

The site sets COOP `same-origin` and COEP `credentialless` response headers to permit cross-origin isolation and threaded WASM where the browser allows it. The model is fetched from its public model host and cached by the browser runtime. The document text itself is not sent to a server by the current app.

## Measured bottleneck

I used the repository's local development server and `browser-use`'s isolated Chromium. The test text was 480 words, which Awaaz split into 25 chunks. The browser had eight reported hardware threads and was cross-origin isolated. Although `navigator.gpu` existed, `requestAdapter()` returned no adapter; the app correctly selected WASM/CPU. The model was not already cached in this clean browser.

| Measurement | Observed result |
| --- | ---: |
| Model assets reported by the worker | 92,364,770 bytes (about 88 MiB) |
| Init message to model ready | 74.6 s |
| Init message to 100% model-asset progress | 37.7 s |
| 100% asset progress to model ready | 36.9 s |
| Chunk generation samples | 47.3–109.5 s per chunk |
| Audio duration in those five samples | 3.2–7.6 s |
| RTF across five sequential samples | 12.3–14.7 (mean 14.0) |
| Observed gaps between two played chunks | 15.6 s, then 68.6 s |

RTF is `generation time / generated audio duration`; 1.0 is real-time, and a value above 1 means inference is slower than playback. The five sampled chunks were 48–124 characters. Their RTF stayed between about 12 and 15, so these measurements do not support changing the 280-character cap as a fix. The current browser CPU path cannot sustain continuous Natural-voice playback, even with four-chunk prefetch. Prefetch can cover a short temporary slowdown, but it cannot compensate when generation remains roughly fourteen times slower than playback.

The trace also showed 3,644 worker progress messages before model download progress reached 77%. The old worker posted progress on each underlying model-file progress callback, and the UI handled each update as React state. This is avoidable main-thread message and render work. The updated worker reports only changed whole percentages and waits for a meaningful aggregate download total (at least 1 MB) before showing a percentage; that avoids a small metadata file briefly showing 100% before the model weights arrive. A deterministic unit test verifies no more than 101 updates for a 92 MB download reported in 16 KiB increments. Model loading and the WebGPU-only post-download warm-up phase are reported separately.

### Long-document preparation checks

I used the production build in isolated local Chromium with synthetic text, without starting speech generation for the long samples. A 480-word sample prepared 25 chunks, 5,520 words prepared 276 chunks, and approximately 23,820 words (133,392 characters) prepared 1,191 chunks. The largest sample rendered the chunk list in about 481 ms in this one browser run, with no visible error. These checks exercise text preparation and UI rendering only; they do not establish memory behavior over a full audiobook session or speech-generation throughput on long documents. The automated browser harness required inserting the largest string in smaller blocks because of its own CDP message limit.

This run did **not** test a WebGPU adapter, a physically low-memory device, a slow network throttle, a full 5,000- or 20,000-word speech session, or a production deployment. It is evidence that a CPU/WASM fallback can be unusably slow on this machine, not proof that the GPU path or all supported devices are slow. Use `?debug-tts=1` on a production preview (or the browser console in development) to collect device-specific model, generation, buffering, RTF, and playback-gap events. Logs contain text lengths and timing only; they do not include book text.

After adding instrumentation, I repeated a short smoke test against the local production build in isolated Chromium with the model assets already cached. Model startup took 38.5 s (16.6 s model load and 20.3 s warm-up). One 31-character chunk took 36.2 s to generate 2.375 s of audio (RTF 15.24), consistent with the original CPU/WASM result. The player had prefetched that audio before I clicked Play; starting the cached buffer then took 4.3 ms. This validates the metrics and cached playback path, but is not a cold-click time-to-first-audio measurement or a performance improvement. The refreshed worker reported 53 progress updates, starting at 1%; it did not expose the earlier false 44/44 metadata event.

After skipping synthetic warm-up on WASM, a local production-build smoke test in isolated Chromium selected CPU/WASM. On this run the model reached ready in 36.6 s, including model loading, and reported `warmupMs: 0`. The first 34-character test sentence generated 2.65 s of audio in 19.35 s (RTF about 7.3); telemetry recorded first audio 19.49 s after Play. This confirms that the CPU path now spends its first inference on requested text, but it remains slower than playback and can still produce long gaps. It is one run, not a controlled before/after benchmark, and its timings are device- and cache-dependent. The browser remained interactive during generation; audible output was not independently assessed.

### Production live-site follow-up

On 2026-12-07, I measured the deployed `https://awaaz.codingmoves.com/` page in isolated Chromium with `?debug-tts=1`. This browser was cross-origin isolated, but `navigator.gpu.requestAdapter()` returned no adapter, so the worker selected CPU/WASM. The cold model download reported 92,364,770 bytes (about 88 MiB); model startup took 84.36 s, of which 82.56 s was model loading and no time was spent in WASM warm-up. A synthetic 22-character sentence generated 2.175 s of audio in 8.39 s (RTF about 3.86); first audio began 8.48 s after Play. This is one browser, network, and device run, not a representative production benchmark. It confirms that cold startup dominates first-use delay and CPU synthesis remains slower than playback.

While a natural-voice draft is idle for 1.2 seconds, the reader prepares its chunks once and asks the worker to generate only the first one. Opening that same text reuses its in-flight request or cached audio, then restores the normal four-chunk look-ahead for continuous playback. Editing the draft invalidates stale audio; the worker finishes its current inference before starting the new text. This overlaps first-chunk work with model loading and text entry while limiting speculative work before the user opens the book. It does not reduce the model download or CPU/WASM inference time, and someone who presses Start and Play immediately can still wait for generation.

## Kokoro streaming and chunk sizes

The upstream [`kokoro-js` README](https://github.com/hexgrad/kokoro/blob/main/kokoro.js/README.md) documents `KokoroTTS.stream()` and `TextSplitterStream`. The stream API yields a completed `{ text, phonemes, audio }` result for each sentence. In the installed `kokoro-js` 1.2.1 source, `stream()` awaits the same `generate_from_ids()` inference for each sentence before yielding it. `TextSplitterStream` is useful when text itself arrives incrementally; Awaaz already has the whole book and performs its own sentence preparation. Switching to that API would not stream audio frames within a sentence or make the measured WASM inference faster.

The existing one-request-at-a-time policy is deliberate for a single in-browser model and keeps seeks from accumulating a queue. Increasing concurrency without per-device GPU/WASM memory and throughput measurements risks competing inferences and memory pressure. The measured short chunks were all far slower than real time, so neither parallel requests nor a larger prefetch count is justified as a general fix. A model/engine that runs faster, or a user-selected managed TTS engine, is needed on devices whose local RTF is above 1.

## Other implementations reviewed

- [Textusound](https://github.com/mmacy/textusound) is a browser-only Kokoro/Transformers.js app. Its README describes Worker inference, a cached local model, WebGPU with WASM fallback, sentence-by-sentence generation, and stitched audio. It makes no claim that a server fixes local inference speed.
- [Kokoro Reader (armand0e)](https://github.com/armand0e/kokoro-reader) is a local Chrome extension. Its README says it downloads and caches the model, uses WebGPU or WASM, and generates sentences ahead of playback. This is close to Awaaz's current architecture.
- [Kokoro Reader (JCallicoat)](https://github.com/JCallicoat/kokoro-reader) is a different browser extension that sends selected text to Kokoro-FastAPI or an OpenAI-compatible TTS server and consumes raw-PCM HTTP streaming. This demonstrates a server-backed option, but it sends the selected text to that server.
- [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) offers CPU and GPU Docker images, an OpenAI-compatible API, streaming response formats, and server-side model/runtime management. Its configuration documents one Uvicorn worker by default; adding workers duplicates model memory. Awaaz would need to operate or pay for a reachable service and protect it from abuse.
- The original [rhasspy/piper](https://github.com/rhasspy/piper) project is archived and directs development to [OHF-Voice/piper1-gpl](https://github.com/OHF-Voice/piper1-gpl). Piper can emit raw PCM to stdout as synthesis proceeds. A [Piper HTTP-server PR](https://github.com/OHF-Voice/piper1-gpl/pull/84/files) documents a realtime mode, but it is not evidence of a generally deployed hosted service or a performance result for Awaaz.
- [ElevenLabs' HTTP streaming API](https://elevenlabs.io/docs/api-reference/streaming) returns audio bytes progressively. Its separate [WebSocket API](https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/realtime-tts) accepts incremental text over a persistent connection, which is more useful for live-generated text than for a book already present in the browser.

These projects illustrate two real patterns: local inference with Worker-side sentence generation and a look-ahead buffer; or remote inference with audio bytes streamed as they are generated. Marketing claims and repository sample RTF figures were not treated as Awaaz benchmarks.

## Backend and transport decision

| Option | Benefits | Costs and limits | Awaaz fit now |
| --- | --- | --- | --- |
| Existing local Kokoro | Text stays in the browser; no per-character inference bill; works after model download; no service to operate | Large first-use model download; device/GPU support and throughput vary; CPU WASM can be far slower than playback | Keep as the default and preserve it |
| Hybrid local + managed TTS | Can give slower devices a faster remote engine while retaining local/private mode | Text leaves the device after explicit choice; vendor usage charges, service outages, API-key protection, abuse controls, rate limits, and provider-specific voice support | Best future option if users accept the privacy/cost tradeoff and maintainers select a provider |
| Fully server-side Kokoro | Server can keep a model warm, queue requests, and use a dedicated GPU/CPU host | Requires GPU-capable hosting, model operations, cold-start/concurrency handling, monitoring, scaling budget, and sending book text to the service | Too much service ownership for current app; measure demand before committing |

Vercel remains suitable for the Next.js frontend and could host a lightweight Node.js route that validates a request and proxies a provider stream. As of December 2026, [Vercel's Function limits](https://vercel.com/docs/functions/limitations) say Fluid Compute Node.js functions default to 300 seconds; Hobby tops out at 300 seconds, Pro and Enterprise at 800 seconds generally available, with 1,800 seconds in beta on eligible configurations. The duration includes time spent sending a streamed response. Edge functions must begin streaming within 25 seconds and can stream for up to 300 seconds. Function memory is 2 GB / 1 vCPU on Hobby and up to 4 GB / 2 vCPUs on Pro/Enterprise. Request bodies are 4.5 MB by default; 20 MiB is a beta opt-in for eligible Node.js plans. These are useful limits for a proxy but still require provider timeouts, payload limits, and plan-aware deployment. Vercel automatically scales function invocations, but that does not provide or reserve downstream inference capacity; a public API still needs application-level rate limits and provider quota handling.

[HTTP streaming is supported](https://vercel.com/docs/functions/streaming-functions), and [WebSockets became generally available for Vercel Functions in October 2026](https://vercel.com/changelog/websocket-support-is-now-generally-available); WebSockets follow the same function limits and pricing. A complete book is already present in the browser, so request/response HTTP with streamed audio is simpler than a persistent duplex socket. Vercel's [serverless GPU guide](https://vercel.com/i/what-is-serverless-gpu) describes Vercel as the application/CPU layer routing inference to external GPU providers; it does not provide native GPU execution in a function. A Vercel route should therefore orchestrate or stream a remote provider, not host a long-lived Kokoro GPU model.

For a managed provider, the current [Google Cloud TTS price page](https://cloud.google.com/text-to-speech/pricing) lists per-character prices and monthly free quotas: for example, Chirp 3 HD at $30 per million characters after its first million free, Neural2 at $16 per million after its first million free, and Standard/WaveNet at $4 per million after their first four million free. At a rough 6 characters per word, a 20,000-word book is about 120,000 characters: approximately $3.60, $1.92, or $0.48 respectively before free quota, provider-specific limits, and taxes. That is a cost illustration only; it is not a provider selection, quality comparison, or measured latency result.

If Awaaz later adds a cloud engine, use a same-origin `POST` with a streamed response body for a complete document or sentence sequence. Stream audio bytes directly and keep status in headers or a small response envelope; use SSE only for text status events, not binary audio. Use WebSockets only if the product later streams text into synthesis interactively or needs sustained duplex control. Use `AbortController` on seek/stop, apply strict input limits and server-side rate limiting, keep provider keys only on the server, avoid logging or storing document text, and present an explicit opt-in explaining that text leaves the device. Keep browser speech and local Kokoro available when the provider is down or the user declines cloud processing.

The present PR does not add a cloud route or choose a provider. A public paid-TTS proxy without an account system needs a real abuse/rate-limit design and an approved budget; silently transmitting books would also contradict Awaaz's current privacy promise. Those product decisions should precede a provider integration.

## Instrumentation added

The player emits optional diagnostic events for model download progress, model load and warm-up time, generation request and inference time, audio duration, RTF, cached audio duration, buffering waits, playback gaps, and generation failures. If a user pauses while audio is still buffering, `buffering-paused` records the partial wait; a later resume starts a fresh wait if audio is still unavailable. Development logs are enabled by default; production logs require `?debug-tts=1`. Events contain no source text, only its character count. Worker download progress is sent only when the visible whole percentage changes, rather than for every model-file read, and progress is gated until the aggregate download total is large enough to represent the model rather than a small metadata file. The build refreshes the generated browser helper in `public/vendor/` before Next.js copies static assets, so local builds and deployment builds use the same progress logic.

The diagnostics are measurement support, not a performance claim. They let maintainers compare the actual WebGPU and WASM paths, network conditions, and representative books on devices they can access before changing chunk sizes or opening a cloud path.
