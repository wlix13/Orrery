// Cloudflare Access JWT verification: RS256 assertions against the team's
// public keys at /cdn-cgi/access/certs.

export const ACCESS_HEADER = "Cf-Access-Jwt-Assertion";

const KEY_TTL_MS = 60 * 60 * 1000;
const REFRESH_FLOOR_MS = 60 * 1000;
const MAX_STALE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;
const INFLIGHT_MAX_AGE_MS = FETCH_TIMEOUT_MS + 2 * 1000;
const CLOCK_SKEW_S = 60;

interface Jwks {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  lastAttemptAt: number;
}

interface InflightJwks {
  promise: Promise<Jwks>;
  startedAt: number;
}

interface AccessHeader {
  alg?: string;
  kid?: string;
}

interface AccessClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  email?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const jwksCache = new Map<string, Jwks>();
const inflightJwks = new Map<string, InflightJwks>();

function decodeSegment(segment: string): Uint8Array {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJson<T>(segment: string): T {
  return JSON.parse(textDecoder.decode(decodeSegment(segment))) as T;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("access certs: timed out"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("access certs: timed out"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function fetchJwks(url: string): Promise<Jwks> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("access certs: timed out")), FETCH_TIMEOUT_MS);

  try {
    const response = await raceAbort(fetch(url, { signal: controller.signal }), controller.signal);
    if (!response.ok) {
      throw new Error(`access certs: HTTP ${response.status}`);
    }

    const body = (await raceAbort(response.json(), controller.signal)) as { keys?: JsonWebKey[] };
    const keys = new Map<string, CryptoKey>();

    for (const jwk of body.keys ?? []) {
      const kid = (jwk as { kid?: string }).kid;
      if (!kid || jwk.kty !== "RSA") continue;

      keys.set(
        kid,
        await raceAbort(
          crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
          controller.signal,
        ),
      );
    }

    if (keys.size === 0) {
      throw new Error("access certs: no usable RSA keys");
    }

    const now = Date.now();
    return { keys, fetchedAt: now, lastAttemptAt: now };
  } finally {
    clearTimeout(timer);
  }
}

// Refetches on expiry, and on an unknown kid, at most once per REFRESH_FLOOR_MS
// so forged kids cannot drive the certs endpoint. A failed refetch keeps the
// cached keys for up to MAX_STALE_MS.
async function signingKey(teamDomain: string, kid: string): Promise<CryptoKey> {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  let jwks = jwksCache.get(url);

  const cached = jwks;
  const now = Date.now();
  const age = cached ? now - cached.fetchedAt : Infinity;
  const sinceAttempt = cached ? now - cached.lastAttemptAt : Infinity;
  if (sinceAttempt > REFRESH_FLOOR_MS && (age > KEY_TTL_MS || !cached?.keys.has(kid))) {
    let entry = inflightJwks.get(url);
    if (entry && now - entry.startedAt > INFLIGHT_MAX_AGE_MS) {
      inflightJwks.delete(url);
      entry = undefined;
    }
    if (!entry) {
      const startedAt = now;
      const promise = fetchJwks(url)
        .then((fresh) => {
          if (inflightJwks.get(url)?.promise === promise) {
            jwksCache.set(url, fresh);
          }
          return fresh;
        })
        .finally(() => {
          if (inflightJwks.get(url)?.promise === promise) {
            inflightJwks.delete(url);
          }
        });
      // Prevent unhandled rejection if initiating caller is cancelled or times out.
      promise.catch(() => {});
      entry = { promise, startedAt };
      inflightJwks.set(url, entry);
    }

    const waitController = new AbortController();
    const waitTimer = setTimeout(
      () => waitController.abort(new Error("access certs: timed out")),
      FETCH_TIMEOUT_MS,
    );
    try {
      const fetched = await raceAbort(entry.promise, waitController.signal);
      jwks = jwksCache.get(url) ?? fetched;
    } catch (err: unknown) {
      const latest = jwksCache.get(url);
      const fallback = latest ?? cached;
      if (!fallback) throw err;
      console.log("access certs refresh failed, using cached keys:", err instanceof Error ? err.message : err);
      if (!latest || latest === cached) {
        fallback.lastAttemptAt = Date.now();
      }
      jwks = fallback;
    } finally {
      clearTimeout(waitTimer);
    }
  }

  if (jwks && Date.now() - jwks.fetchedAt > MAX_STALE_MS) {
    throw new Error("access certs: cached keys too old");
  }

  const key = jwks?.keys.get(kid);
  if (!key) {
    throw new Error(`no Access signing key for kid ${kid}`);
  }

  return key;
}

function audienceMatches(aud: string | string[] | undefined, want: string): boolean {
  if (typeof aud === "string") return aud === want;
  return Array.isArray(aud) && aud.includes(want);
}

/** Verifies an Access assertion and returns the authenticated email. */
export async function verifyAccessJwt(assertion: string, teamDomain: string, audience: string): Promise<string> {
  const parts = assertion.split(".");
  if (parts.length !== 3) {
    throw new Error("malformed assertion");
  }

  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];

  const header = decodeJson<AccessHeader>(rawHeader);
  if (header.alg !== "RS256") {
    throw new Error(`unexpected algorithm ${header.alg}`);
  }
  if (!header.kid) {
    throw new Error("assertion has no kid");
  }

  const key = await signingKey(teamDomain, header.kid);
  const signed = textEncoder.encode(`${rawHeader}.${rawPayload}`);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decodeSegment(rawSignature), signed);
  if (!valid) {
    throw new Error("signature does not verify");
  }

  const claims = decodeJson<AccessClaims>(rawPayload);
  const now = Math.floor(Date.now() / 1000);

  if (claims.iss !== `https://${teamDomain}`) {
    throw new Error(`unexpected issuer ${claims.iss}`);
  }
  if (!audienceMatches(claims.aud, audience)) {
    throw new Error("audience mismatch");
  }
  if (typeof claims.exp !== "number" || now > claims.exp + CLOCK_SKEW_S) {
    throw new Error("assertion expired");
  }
  if (typeof claims.nbf === "number" && now < claims.nbf - CLOCK_SKEW_S) {
    throw new Error("assertion not yet valid");
  }
  if (!claims.email) {
    throw new Error("assertion carries no email");
  }

  return claims.email;
}
