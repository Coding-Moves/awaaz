import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import test from "node:test";
import cloudTts, { MonthlyUsage } from "../cloudflare/worker.mjs";

const ORIGIN = "https://awaaz.codingmoves.com";
const ENDPOINT = "https://tts.example/synthesize";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SERVICE_ACCOUNT = JSON.stringify({
  client_email: "awaaz-test@project.example.iam.gserviceaccount.com",
  private_key_id: "test-key-id",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
});

function makeEnv({ rateLimitSuccess = true, budgetStatus = 200, configured = true } = {}) {
  const reservations = [];
  const rateLimitKeys = [];
  const env = {
    ALLOWED_ORIGINS: ORIGIN,
    GOOGLE_TTS_SERVICE_ACCOUNT: configured ? SERVICE_ACCOUNT : "",
    MONTHLY_USAGE: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (_url, init) => {
          reservations.push(JSON.parse(init.body));
          return new Response("budget", { status: budgetStatus });
        },
      }),
    },
    SPEECH_RATE_LIMITER: {
      limit: async ({ key }) => {
        rateLimitKeys.push(key);
        return { success: rateLimitSuccess };
      },
    },
  };
  return { env, reservations, rateLimitKeys };
}

function makeRequest(body, { origin = ORIGIN, method = "POST", ip = "203.0.113.10" } = {}) {
  const headers = new Headers({ Origin: origin, "CF-Connecting-IP": ip });
  if (method === "POST") headers.set("Content-Type", "application/json");
  return new Request(ENDPOINT, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

test("answers allowed preflight without invoking quota or synthesis", async () => {
  const { env, reservations, rateLimitKeys } = makeEnv();
  const response = await cloudTts.fetch(makeRequest(undefined, { method: "OPTIONS" }), env);

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.deepEqual(reservations, []);
  assert.deepEqual(rateLimitKeys, []);
});

test("rejects an unlisted origin without granting it CORS access", async () => {
  const { env, reservations } = makeEnv();
  const response = await cloudTts.fetch(makeRequest({ text: "hello" }, { origin: "https://attacker.example" }), env);

  assert.equal(response.status, 403);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  assert.deepEqual(reservations, []);
});

test("rejects invalid and oversized input before reserving usage", async () => {
  for (const [body, status] of [
    ["{", 400],
    [null, 400],
    [{ text: "   " }, 400],
    [{ text: "a".repeat(4_801) }, 400],
    [{ text: "hello", speed: 9 }, 400],
    [JSON.stringify({ text: "a".repeat(16_000) }), 413],
  ]) {
    const { env, reservations } = makeEnv();
    const response = await cloudTts.fetch(makeRequest(body), env);
    assert.equal(response.status, status);
    assert.deepEqual(reservations, []);
  }
});

test("reserves characters, exchanges a signed service-account assertion, and returns MP3 bytes", async (t) => {
  const { env, reservations, rateLimitKeys } = makeEnv();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let upstreamUrl;
  let upstreamHeaders;
  let upstreamBody;
  let tokenRequest;
  let tokenExchanges = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      tokenExchanges++;
      tokenRequest = init;
      return new Response(JSON.stringify({ access_token: "test-access-token", expires_in: 3600 }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    upstreamUrl = String(url);
    upstreamHeaders = new Headers(init.headers);
    upstreamBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ audioContent: btoa("fake-mp3-audio") }), {
      headers: { "Content-Type": "application/json" },
    });
  };

  const response = await cloudTts.fetch(makeRequest({ text: "Hello world.", voice: "en-US-Wavenet-D", speed: 1.25 }), env);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "audio/mpeg");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(await response.text(), "fake-mp3-audio");
  assert.equal(upstreamUrl, "https://texttospeech.googleapis.com/v1/text:synthesize");
  assert.equal(upstreamHeaders.get("Authorization"), "Bearer test-access-token");
  assert.equal(upstreamHeaders.get("X-Goog-Api-Key"), null);
  const form = new URLSearchParams(tokenRequest.body);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header, claims, signature] = form.get("assertion").split(".");
  assert.equal(JSON.parse(Buffer.from(header, "base64url").toString()).kid, "test-key-id");
  const decodedClaims = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.equal(decodedClaims.iss, "awaaz-test@project.example.iam.gserviceaccount.com");
  assert.equal(decodedClaims.scope, "https://www.googleapis.com/auth/cloud-platform");
  assert.equal(decodedClaims.aud, "https://oauth2.googleapis.com/token");
  assert.equal(
    verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url")),
    true,
  );
  assert.equal(upstreamBody.voice.name, "en-US-Wavenet-D");
  assert.equal(upstreamBody.audioConfig.speakingRate, 1.25);
  assert.equal(upstreamBody.input.text, "Hello world.");
  assert.equal(reservations[0].characters, "Hello world.".length);
  assert.equal(reservations[0].limit, 3_000_000);
  assert.deepEqual(rateLimitKeys, ["203.0.113.10"]);

  const repeated = await cloudTts.fetch(makeRequest({ text: "Again." }), env);
  assert.equal(repeated.status, 200);
  assert.equal(tokenExchanges, 1, "the Worker should reuse its short-lived access token");
});

test("fails closed when the IP limiter or shared character cap rejects use", async () => {
  const limited = makeEnv({ rateLimitSuccess: false });
  const rateLimitedResponse = await cloudTts.fetch(makeRequest({ text: "hello" }), limited.env);
  assert.equal(rateLimitedResponse.status, 429);
  assert.deepEqual(limited.reservations, []);

  const exhausted = makeEnv({ budgetStatus: 429 });
  const quotaResponse = await cloudTts.fetch(makeRequest({ text: "hello" }), exhausted.env);
  assert.equal(quotaResponse.status, 429);
  assert.deepEqual(exhausted.reservations[0].characters, 5);
});

test("returns unavailable before reserving if the provider secret is missing", async () => {
  const { env, reservations } = makeEnv({ configured: false });
  const response = await cloudTts.fetch(makeRequest({ text: "hello" }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(reservations, []);
});

function makeDurableState() {
  const values = new Map();
  let tail = Promise.resolve();
  return {
    storage: {
      get: async (key) => values.get(key),
      put: async (key, value) => values.set(key, value),
    },
    blockConcurrencyWhile(callback) {
      const result = tail.then(callback);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}

async function reserve(counter, month, characters, limit = 3_000_000) {
  return counter.fetch(new Request("https://monthly-usage/reserve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ month, characters, limit }),
  }));
}

test("serializes monthly reservations, enforces the hard cap, and resets by month", async () => {
  const counter = new MonthlyUsage(makeDurableState());
  assert.equal((await reserve(counter, "2026-12", 2_000_000)).status, 200);

  const simultaneous = await Promise.all([
    reserve(counter, "2026-12", 600_000),
    reserve(counter, "2026-12", 600_000),
  ]);
  assert.deepEqual(simultaneous.map((response) => response.status).sort(), [200, 429]);
  assert.equal((await reserve(counter, "2027-01", 3_000_000)).status, 200);
});
