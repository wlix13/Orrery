import { beforeAll, expect, test, vi } from "vitest";
import { verifyAccessJwt } from "./access";
import {
  AUD,
  CERTS_URL,
  TEAM,
  b64url,
  generateKeys,
  mint,
  publicJwk,
  validClaims,
  type AccessJwk,
  type Claims,
  type MintOptions,
} from "./testkit";

let keys: CryptoKeyPair;
let foreignKeys: CryptoKeyPair;

const verify = (assertion: string) => verifyAccessJwt(assertion, TEAM, AUD);
const assertion = (claims: Claims = {}, opts: MintOptions = {}) => mint(keys.privateKey, validClaims(claims), opts);

beforeAll(async () => {
  keys = await generateKeys();
  foreignKeys = await generateKeys();

  const jwks: { keys: AccessJwk[] } = { keys: [await publicJwk(keys, "key-1")] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== CERTS_URL) throw new Error(`unexpected fetch: ${input}`);
    return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
  });
});

test("accepts a valid assertion", async () => {
  await expect(verify(await assertion())).resolves.toBe("ops@example.com");
});

test("accepts an array audience containing ours", async () => {
  await expect(verify(await assertion({ aud: ["other", AUD] }))).resolves.toBe("ops@example.com");
});

test.each([
  ["wrong audience", { aud: "someone-elses-app" }, /audience/],
  ["wrong issuer", { iss: "https://evil.cloudflareaccess.com" }, /issuer/],
  ["expired", { exp: Math.floor(Date.now() / 1000) - 3600 }, /expired/],
  ["not yet valid", { nbf: Math.floor(Date.now() / 1000) + 3600 }, /not yet valid/],
  ["no email", { email: undefined }, /no email/],
])("rejects %s", async (_name, claims, want) => {
  await expect(verify(await assertion(claims))).rejects.toThrow(want);
});

test("rejects an algorithm swap", async () => {
  await expect(verify(await assertion({}, { alg: "HS256" }))).rejects.toThrow(/algorithm/);
});

test("rejects an unknown kid", async () => {
  await expect(verify(await assertion({}, { kid: "rotated-out" }))).rejects.toThrow(/no Access signing key/);
});

test("rejects a signature from a foreign key", async () => {
  await expect(verify(await mint(foreignKeys.privateKey, validClaims()))).rejects.toThrow(/signature/);
});

test("rejects tampered claims", async () => {
  const [header, , signature] = (await assertion()).split(".") as [string, string, string];
  const forged = b64url(JSON.stringify(validClaims({ email: "attacker@example.com" })));
  await expect(verify(`${header}.${forged}.${signature}`)).rejects.toThrow(/signature/);
});

test("rejects a malformed assertion", async () => {
  await expect(verify("not.a.jwt.at.all")).rejects.toThrow(/malformed/);
});

test("coalesces concurrent cold-start JWKS fetches", async () => {
  const coldTeam = "cold.cloudflareaccess.com";
  const coldCertsUrl = `https://${coldTeam}/cdn-cgi/access/certs`;
  const jwks: { keys: AccessJwk[] } = { keys: [await publicJwk(keys, "key-1")] };
  const prevFetch = globalThis.fetch;
  let fetches = 0;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== coldCertsUrl) throw new Error(`unexpected fetch: ${input}`);
    fetches += 1;
    await Promise.resolve();
    return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
  });

  try {
    const token = await assertion({ iss: `https://${coldTeam}` });
    const results = await Promise.all([
      verifyAccessJwt(token, coldTeam, AUD),
      verifyAccessJwt(token, coldTeam, AUD),
      verifyAccessJwt(token, coldTeam, AUD),
    ]);
    expect(results).toEqual(["ops@example.com", "ops@example.com", "ops@example.com"]);
    expect(fetches).toBe(1);
  } finally {
    vi.stubGlobal("fetch", prevFetch);
  }
});

test("keeps serving cached keys when a post-TTL refresh fails, with backoff", async () => {
  const staleTeam = "stale.cloudflareaccess.com";
  const staleCertsUrl = `https://${staleTeam}/cdn-cgi/access/certs`;
  const jwks: { keys: AccessJwk[] } = { keys: [await publicJwk(keys, "key-1")] };
  const prevFetch = globalThis.fetch;
  let fetches = 0;
  let certsUp = true;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== staleCertsUrl) throw new Error(`unexpected fetch: ${input}`);
    fetches += 1;
    if (!certsUp) return new Response("down", { status: 503 });
    return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
  });
  vi.useFakeTimers({ toFake: ["Date"] });

  const verifyStale = async () => verifyAccessJwt(await assertion({ iss: `https://${staleTeam}` }), staleTeam, AUD);
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  try {
    await expect(verifyStale()).resolves.toBe("ops@example.com");
    expect(fetches).toBe(1);

    certsUp = false;
    advance(61 * 60 * 1000);
    await expect(verifyStale()).resolves.toBe("ops@example.com");
    await expect(verifyStale()).resolves.toBe("ops@example.com");
    expect(fetches).toBe(2);

    advance(61 * 1000);
    await expect(verifyStale()).resolves.toBe("ops@example.com");
    expect(fetches).toBe(3);

    advance(25 * 60 * 60 * 1000);
    await expect(verifyStale()).rejects.toThrow(/too old/);
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("fetch", prevFetch);
  }
});

test("aborts a hanging certs refresh and clears inflight so later retries succeed", async () => {
  const timeoutTeam = "timeout.cloudflareaccess.com";
  const timeoutCertsUrl = `https://${timeoutTeam}/cdn-cgi/access/certs`;
  const jwks: { keys: AccessJwk[] } = { keys: [await publicJwk(keys, "key-1")] };
  const prevFetch = globalThis.fetch;
  let fetches = 0;
  let hang = false;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== timeoutCertsUrl) throw new Error(`unexpected fetch: ${input}`);
    fetches += 1;
    if (hang) {
      return new Promise<Response>(() => {});
    }
    return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  const verifyTimeout = async () => verifyAccessJwt(await assertion({ iss: `https://${timeoutTeam}` }), timeoutTeam, AUD);
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  try {
    await expect(verifyTimeout()).resolves.toBe("ops@example.com");
    expect(fetches).toBe(1);

    hang = true;
    advance(61 * 60 * 1000);
    const token = await assertion({ iss: `https://${timeoutTeam}` });
    const pending = verifyAccessJwt(token, timeoutTeam, AUD);
    await vi.waitFor(() => expect(fetches).toBe(2));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toBe("ops@example.com");

    hang = false;
    advance(61 * 1000);
    await expect(verifyTimeout()).resolves.toBe("ops@example.com");
    expect(fetches).toBe(3);
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("fetch", prevFetch);
  }
});

test("evicts stale inflight JWKS entry after max age and starts a fresh fetch", async () => {
  const deadTeam = "dead-inflight.cloudflareaccess.com";
  const deadCertsUrl = `https://${deadTeam}/cdn-cgi/access/certs`;
  const jwks: { keys: AccessJwk[] } = { keys: [await publicJwk(keys, "key-1")] };
  const prevFetch = globalThis.fetch;
  let fetches = 0;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== deadCertsUrl) throw new Error(`unexpected fetch: ${input}`);
    fetches += 1;
    if (fetches === 1) {
      return new Promise<Response>(() => {});
    }
    return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } });
  });
  vi.useFakeTimers({ toFake: ["Date"] });

  try {
    const token = await assertion({ iss: `https://${deadTeam}` });
    void verifyAccessJwt(token, deadTeam, AUD).catch(() => {});
    await vi.waitFor(() => expect(fetches).toBe(1));

    // Simulate initiating request cancelled before its timer/finally ran.
    vi.setSystemTime(Date.now() + 13_000);
    await expect(verifyAccessJwt(token, deadTeam, AUD)).resolves.toBe("ops@example.com");
    expect(fetches).toBe(2);
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("fetch", prevFetch);
  }
});

test("evicted slow refresh does not overwrite newer cache and timed-out waiter uses latest cache", async () => {
  const raceTeam = "race.cloudflareaccess.com";
  const raceCertsUrl = `https://${raceTeam}/cdn-cgi/access/certs`;
  const rotatedKeys = await generateKeys();
  const oldJwks: { keys: AccessJwk[] } = { keys: [await publicJwk(keys, "key-old")] };
  const newJwks: { keys: AccessJwk[] } = { keys: [await publicJwk(rotatedKeys, "key-new")] };
  const prevFetch = globalThis.fetch;

  let fetches = 0;
  let oldImportStarted = false;
  let releaseOldImport!: () => void;
  let resolveOldImportDone!: () => void;
  const oldImportDone = new Promise<void>((resolve) => {
    resolveOldImportDone = resolve;
  });

  const origImportKey = crypto.subtle.importKey.bind(crypto.subtle);
  const importSpy = vi.spyOn(crypto.subtle, "importKey").mockImplementation(async (format, keyData, algorithm, extractable, keyUsages) => {
    if (format === "jwk" && typeof keyData === "object" && keyData !== null && "kid" in keyData && (keyData as AccessJwk).kid === "key-old") {
      oldImportStarted = true;
      await new Promise<void>((resolve) => {
        releaseOldImport = resolve;
      });
      try {
        return await origImportKey(format, keyData, algorithm, extractable, keyUsages);
      } finally {
        resolveOldImportDone();
      }
    }
    return origImportKey(format as "jwk", keyData as JsonWebKey, algorithm, extractable, keyUsages);
  });

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== raceCertsUrl) throw new Error(`unexpected fetch: ${input}`);
    fetches += 1;
    if (fetches === 1) {
      return new Response(JSON.stringify(oldJwks), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(newJwks), { headers: { "content-type": "application/json" } });
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  try {
    const oldToken = await mint(keys.privateKey, validClaims({ iss: `https://${raceTeam}` }), { kid: "key-old" });
    const newToken = await mint(rotatedKeys.privateKey, validClaims({ iss: `https://${raceTeam}` }), { kid: "key-new" });

    // Start first request whose importKey pauses; it will be evicted at 13s.
    const firstWaiter = verifyAccessJwt(newToken, raceTeam, AUD);
    await vi.waitFor(() => expect(oldImportStarted).toBe(true));

    // Advance past INFLIGHT_MAX_AGE_MS (12s) so a second request evicts and replaces it.
    vi.setSystemTime(Date.now() + 13_000);
    await expect(verifyAccessJwt(newToken, raceTeam, AUD)).resolves.toBe("ops@example.com");
    expect(fetches).toBe(2);

    // Release the paused importKey before the 10s waiter timer fires so fetchJwks resolves into .then().
    releaseOldImport();
    await oldImportDone;
    await new Promise<void>((r) => queueMicrotask(r));
    await new Promise<void>((r) => queueMicrotask(r));
    await expect(verifyAccessJwt(newToken, raceTeam, AUD)).resolves.toBe("ops@example.com");
    await expect(verifyAccessJwt(oldToken, raceTeam, AUD)).rejects.toThrow(/no Access signing key/);

    // First waiter resolves using the newer cache entry rather than evicted keys.
    await expect(firstWaiter).resolves.toBe("ops@example.com");
  } finally {
    importSpy.mockRestore();
    vi.useRealTimers();
    vi.stubGlobal("fetch", prevFetch);
  }
});

test("timed-out waiter on evicted fetch falls back to newer cache entry", async () => {
  const timeoutTeam = "fallback-latest.cloudflareaccess.com";
  const timeoutCertsUrl = `https://${timeoutTeam}/cdn-cgi/access/certs`;
  const rotatedKeys = await generateKeys();
  const newJwks: { keys: AccessJwk[] } = { keys: [await publicJwk(rotatedKeys, "key-new")] };
  const prevFetch = globalThis.fetch;
  let fetches = 0;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== timeoutCertsUrl) throw new Error(`unexpected fetch: ${input}`);
    fetches += 1;
    if (fetches === 1) {
      return new Promise<Response>(() => {});
    }
    return new Response(JSON.stringify(newJwks), { headers: { "content-type": "application/json" } });
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  try {
    const newToken = await mint(rotatedKeys.privateKey, validClaims({ iss: `https://${timeoutTeam}` }), { kid: "key-new" });
    const firstWaiter = verifyAccessJwt(newToken, timeoutTeam, AUD);
    await vi.waitFor(() => expect(fetches).toBe(1));

    vi.setSystemTime(Date.now() + 13_000);
    await expect(verifyAccessJwt(newToken, timeoutTeam, AUD)).resolves.toBe("ops@example.com");

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(firstWaiter).resolves.toBe("ops@example.com");
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("fetch", prevFetch);
  }
});
