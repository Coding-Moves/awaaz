# Optional Cloud voice setup

Cloud voice is an opt-in engine for deployments where Kokoro's on-device CPU path is too slow. The browser sends one prepared sentence at a time to the Coding Moves Cloudflare Worker; the Worker calls Google Cloud Text-to-Speech and returns MP3 audio. It does not send a whole book or store sentence text. Natural and Browser voices remain available.

## Set up Google Cloud

Use a dedicated Google Cloud project and billing account for Awaaz. Google's free-tier allowance is calculated per billing account, not per project. Enable the Cloud Text-to-Speech API and billing, then create a dedicated service account and a JSON key for the Worker. Google recommends Workload Identity Federation for workloads outside Google Cloud; this implementation uses a service-account key because it can be configured directly as a Cloudflare Worker secret. The Worker signs a short-lived assertion with that key, exchanges it for an OAuth access token, caches the token in memory, and sends it to the synthesis API. Billing must be enabled even when usage stays within the free tier. Google's detailed pricing page currently lists 4 million free WaveNet characters per month; this Worker reserves at most 3 million characters per UTC month. The cap does not guarantee zero charges if Google's billing window differs from UTC, the billing account has other TTS use, or Google changes its free limit. See [Google's authentication guide](https://docs.cloud.google.com/text-to-speech/docs/authentication), [Workload Identity Federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation), [current pricing](https://cloud.google.com/text-to-speech/pricing), and [how free-tier usage is calculated](https://docs.cloud.google.com/free/docs/free-cloud-features).

The service-account key is a long-lived credential. Keep its service account dedicated to Awaaz, grant no broad project roles, store the key only as a Cloudflare secret, and rotate or revoke it if it is exposed. Do not put it in Vercel, source control, or a `NEXT_PUBLIC_` variable. Never send the downloaded JSON key in chat or commit it to the repository.

## Deploy the Cloudflare Worker

From the repository root, sign in to Cloudflare and paste the downloaded service-account JSON when Wrangler prompts for the secret:

```sh
npx wrangler@4 login
npx wrangler@4 secret put GOOGLE_TTS_SERVICE_ACCOUNT --config cloudflare/wrangler.toml
npx wrangler@4 deploy --config cloudflare/wrangler.toml
```

The first deploy creates a SQLite-backed Durable Object that enforces the shared monthly character cap. The Worker also applies an approximate per-IP request limit per Cloudflare location. These rate-limit counts are eventually consistent across locations, so they slow abuse but are not a global hard limit; the Durable Object character cap is global. The [Cloudflare Workers Free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/) includes 100,000 Durable Object requests per day. If that limit is reached, cloud synthesis fails closed.

Add exact origins in `cloudflare/wrangler.toml` under `ALLOWED_ORIGINS`, separated by commas. The default includes the production site and local development. Add a Vercel preview origin if you need to test from one. Redeploy after changing the list. The origin list controls which websites can read responses; it is not user authentication, so the global monthly counter is the actual usage cap.

## Enable the option in Vercel

Set this build-time environment variable for the Vercel deployment that should show Cloud voice:

```text
NEXT_PUBLIC_CLOUD_TTS_URL=https://<your-worker-subdomain>.workers.dev/synthesize
```

Add it to Production or Preview as appropriate, then rebuild and deploy. The engine selector remains hidden when the variable is unset. To test from Vercel Preview, add that exact preview origin to the Worker allowlist first. Local development can point the same variable at the deployed Worker after adding `http://localhost:3000` to the allowlist.

Once enabled, choose **Cloud (sends text)** and press Play to send the current sentence for synthesis. Text is not sent just by opening a book or selecting the engine. The browser prefetches a few sentences ahead only while playback is running. If the service fails or reaches its cap, playback pauses at the sentence and the local engines stay available.

## Usage cap and measurement

The Worker reserves each request's character count before contacting Google, so failed provider requests still count against the cap. The counter stores only the UTC month and total reserved characters. The hard cap is 3,000,000 characters per UTC month, nominally below the 4,000,000-character WaveNet free limit listed on Google's detailed pricing page. A dedicated Google billing account is still required because Google's free tier is shared by all projects attached to that billing account. If Google's billing window differs from UTC, the counter's reset could overlap two billing months; other TTS use or a changed free limit could also result in charges. The Worker cap limits this app's usage, but it is not a billing guarantee.

Cloud voice avoids downloading and running the Kokoro model on the device. Its actual first-audio and between-sentence times depend on the user's network and Google's service, so compare them on the deployed preview before describing a speed improvement as measured. With `?debug-tts=1`, the browser console reports first-audio time, request time, buffered audio, and playback gaps without logging book text.

The Worker forwards text to Google for speech synthesis. Review and publish the updated public privacy policy before enabling this option on the live site, and keep the Cloud engine optional.
