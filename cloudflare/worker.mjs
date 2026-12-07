const GOOGLE_TTS_URL = "https://texttospeech.googleapis.com/v1/text:synthesize";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_TTS_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const MAX_BODY_BYTES = 16_000;
const MAX_TEXT_BYTES = 4_800;
const MONTHLY_CHARACTER_LIMIT = 3_000_000;
const ALLOWED_VOICES = new Set(["en-US-Wavenet-D", "en-US-Wavenet-F"]);
const TOKEN_EARLY_REFRESH_MS = 60_000;

let cachedGoogleToken;
let pendingGoogleToken;

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function encodeJwtPart(value) {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

function decodePrivateKey(pem) {
  const contents = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(contents);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function createGoogleAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const unsignedJwt = `${encodeJwtPart({
    alg: "RS256",
    typ: "JWT",
    ...(typeof serviceAccount.private_key_id === "string" ? { kid: serviceAccount.private_key_id } : {}),
  })}.${encodeJwtPart({
    iss: serviceAccount.client_email,
    scope: GOOGLE_TTS_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: now,
    exp: now + 3600,
  })}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    decodePrivateKey(serviceAccount.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsignedJwt));
  const assertion = `${unsignedJwt}.${base64UrlEncode(new Uint8Array(signature))}`;

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Google OAuth token exchange failed");
  const result = await response.json();
  if (typeof result.access_token !== "string" || !Number.isFinite(result.expires_in)) {
    throw new Error("Google OAuth returned an invalid token");
  }
  cachedGoogleToken = {
    value: result.access_token,
    email: serviceAccount.client_email,
    expiresAt: Date.now() + result.expires_in * 1000,
  };
  return cachedGoogleToken.value;
}

async function getGoogleAccessToken(secret) {
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(secret);
  } catch {
    throw new Error("Google service account secret is invalid JSON");
  }
  if (
    typeof serviceAccount.client_email !== "string" ||
    typeof serviceAccount.private_key !== "string" ||
    !serviceAccount.private_key.includes("BEGIN PRIVATE KEY")
  ) {
    throw new Error("Google service account secret is incomplete");
  }
  if (
    cachedGoogleToken?.email === serviceAccount.client_email &&
    cachedGoogleToken.expiresAt - Date.now() > TOKEN_EARLY_REFRESH_MS
  ) {
    return cachedGoogleToken.value;
  }
  if (pendingGoogleToken?.email === serviceAccount.client_email) return pendingGoogleToken.promise;
  const promise = createGoogleAccessToken(serviceAccount);
  pendingGoogleToken = { email: serviceAccount.client_email, promise };
  try {
    return await promise;
  } finally {
    if (pendingGoogleToken?.promise === promise) pendingGoogleToken = undefined;
  }
}

function json(body, status, origin) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (origin && origin !== "null") addCors(headers, origin);
  return new Response(JSON.stringify(body), { status, headers });
}

function addCors(headers, origin) {
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
}

function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  const allowlist = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return origin && allowlist.includes(origin) ? origin : null;
}

async function reserveCharacters(env, characters) {
  const id = env.MONTHLY_USAGE.idFromName("awaaz-google-tts");
  const stub = env.MONTHLY_USAGE.get(id);
  return stub.fetch("https://monthly-usage/reserve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      month: new Date().toISOString().slice(0, 7),
      characters,
      limit: MONTHLY_CHARACTER_LIMIT,
    }),
  });
}

async function synthesize(request, env, origin) {
  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return json({ error: "Could not read the speech request." }, 400, origin);
  }
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return json({ error: "The speech request is too large." }, 413, origin);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json({ error: "The speech request must be valid JSON." }, 400, origin);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "The speech request must be a JSON object." }, 400, origin);
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const textBytes = new TextEncoder().encode(text).byteLength;
  if (!text || textBytes > MAX_TEXT_BYTES) {
    return json({ error: "Provide text between 1 and 4,800 UTF-8 bytes." }, 400, origin);
  }

  const voice = ALLOWED_VOICES.has(body.voice) ? body.voice : "en-US-Wavenet-F";
  const speed = body.speed === undefined ? 1 : typeof body.speed === "number" ? body.speed : Number.NaN;
  if (!Number.isFinite(speed) || speed < 0.75 || speed > 2) {
    return json({ error: "Speech speed must be between 0.75 and 2." }, 400, origin);
  }
  if (!env.GOOGLE_TTS_SERVICE_ACCOUNT) {
    return json({ error: "The cloud voice service is not configured." }, 503, origin);
  }

  let budget;
  try {
    budget = await reserveCharacters(env, Array.from(text).length);
  } catch {
    return json({ error: "Cloud voice is temporarily unavailable." }, 503, origin);
  }
  if (budget.status === 429) {
    return json({ error: "The shared monthly cloud voice allowance has been used." }, 429, origin);
  }
  if (!budget.ok) {
    return json({ error: "Cloud voice is temporarily unavailable." }, 503, origin);
  }

  let upstream;
  try {
    const accessToken = await getGoogleAccessToken(env.GOOGLE_TTS_SERVICE_ACCOUNT);
    upstream = await fetch(GOOGLE_TTS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: "en-US", name: voice },
        audioConfig: { audioEncoding: "MP3", speakingRate: speed },
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return json({ error: "Cloud voice is temporarily unavailable." }, 503, origin);
  }
  if (!upstream.ok) {
    return json({ error: "Cloud voice is temporarily unavailable." }, 503, origin);
  }

  let audioContent;
  try {
    const result = await upstream.json();
    if (typeof result.audioContent !== "string" || !result.audioContent) throw new Error("Missing audio");
    const binary = atob(result.audioContent);
    audioContent = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return json({ error: "Cloud voice returned invalid audio." }, 502, origin);
  }

  const headers = new Headers({
    "Content-Type": "audio/mpeg",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  addCors(headers, origin);
  return new Response(audioContent, { headers });
}

export class MonthlyUsage {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    let input;
    try {
      input = await request.json();
    } catch {
      return new Response("Bad request", { status: 400 });
    }
    if (
      typeof input.month !== "string" ||
      !/^\d{4}-\d{2}$/.test(input.month) ||
      !Number.isInteger(input.characters) ||
      input.characters < 1 ||
      !Number.isInteger(input.limit) ||
      input.limit !== MONTHLY_CHARACTER_LIMIT
    ) {
      return new Response("Bad request", { status: 400 });
    }

    return this.state.blockConcurrencyWhile(async () => {
      const current = await this.state.storage.get("usage");
      const used = current?.month === input.month ? current.characters : 0;
      if (used + input.characters > MONTHLY_CHARACTER_LIMIT) {
        return new Response("Monthly allowance reached", { status: 429 });
      }
      await this.state.storage.put("usage", {
        month: input.month,
        characters: used + input.characters,
      });
      return new Response("Reserved", { status: 200 });
    });
  }
}

const cloudTtsWorker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return new Response("ok", { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname !== "/synthesize") return new Response("Not found", { status: 404 });

    const origin = allowedOrigin(request, env);
    if (!origin) return json({ error: "This origin is not allowed." }, 403, "null");
    if (request.method === "OPTIONS") {
      const headers = new Headers();
      addCors(headers, origin);
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") {
      return json({ error: "Use POST to synthesize speech." }, 405, origin);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    try {
      const { success } = await env.SPEECH_RATE_LIMITER.limit({ key: ip });
      if (!success) return json({ error: "Too many cloud voice requests. Please wait a minute." }, 429, origin);
    } catch {
      return json({ error: "Cloud voice is temporarily unavailable." }, 503, origin);
    }
    return synthesize(request, env, origin);
  },
};

export default cloudTtsWorker;
