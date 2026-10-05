import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { JwtVerifier, bearerToken } from "../../src/auth/jwt";
import { clock } from "../../src/lib/clock";
import { ApiError } from "../../src/lib/errors";

const ISSUER = "https://proj.supabase.co/auth/v1";
const JWKS_URL = "https://proj.supabase.co/auth/v1/.well-known/jwks.json";
const SUB = "0192f3e7-7c1a-7b4e-9a2d-3f5e6a7b8c9d";

let key1: CryptoKey;
let key2: CryptoKey;
let jwk1: JWK;
let jwk2: JWK;

beforeAll(async () => {
  const a = await generateKeyPair("ES256");
  const b = await generateKeyPair("ES256");
  key1 = a.privateKey;
  key2 = b.privateKey;
  jwk1 = { ...(await exportJWK(a.publicKey)), kid: "k1", alg: "ES256" };
  jwk2 = { ...(await exportJWK(b.publicKey)), kid: "k2", alg: "ES256" };
});

afterEach(() => {
  vi.useRealTimers();
  clock.now = () => Date.now();
});

function jwksServer(keys: () => JWK[]) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ keys: keys() }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function token(
  privateKey: CryptoKey,
  kid: string,
  claims: Record<string, unknown> = {},
  options: { iss?: string; aud?: string; expInS?: number; sub?: string } = {},
): Promise<string> {
  const nowS = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: "authenticated", user_metadata: { full_name: "Asha Rao" }, ...claims })
    .setProtectedHeader({ alg: "ES256", kid })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? "authenticated")
    .setSubject(options.sub ?? SUB)
    .setIssuedAt(nowS)
    .setExpirationTime(nowS + (options.expInS ?? 3600))
    .sign(privateKey);
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  return "OK";
}

describe("JwtVerifier", () => {
  it("accepts a valid Supabase access token and returns the user", async () => {
    const server = jwksServer(() => [jwk1]);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    const user = await verifier.verify(await token(key1, "k1"));
    expect(user.userId).toBe(SUB);
    expect(user.displayName).toBe("Asha Rao");
    expect(user.tokenExp).toBeGreaterThan(Date.now() / 1000);
    expect(server.calls).toEqual([JWKS_URL]);
  });

  it("caches the key set across verifications", async () => {
    const server = jwksServer(() => [jwk1]);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    for (let i = 0; i < 5; i++) await verifier.verify(await token(key1, "k1"));
    expect(server.calls).toHaveLength(1);
  });

  it("allows 30 s of clock skew on exp, but not more", async () => {
    const server = jwksServer(() => [jwk1]);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    expect(await errorCode(verifier.verify(await token(key1, "k1", {}, { expInS: -20 })))).toBe("OK");
    expect(await errorCode(verifier.verify(await token(key1, "k1", {}, { expInS: -40 })))).toBe("TOKEN_EXPIRED");
  });

  it.each([
    ["wrong issuer", { iss: "https://other.supabase.co/auth/v1" }, {}],
    ["wrong audience", { aud: "anon" }, {}],
    ["anon role", {}, { role: "anon" }],
    ["anonymous session", {}, { is_anonymous: true }],
    ["non-UUID subject", { sub: "service-account" }, {}],
  ])("rejects a token with %s as UNAUTHENTICATED", async (_name, options, claims) => {
    const server = jwksServer(() => [jwk1]);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    expect(await errorCode(verifier.verify(await token(key1, "k1", claims, options)))).toBe("UNAUTHENTICATED");
  });

  it("rejects alg=none and HS256 tokens", async () => {
    const server = jwksServer(() => [jwk1]);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const payload = { sub: SUB, iss: ISSUER, aud: "authenticated", role: "authenticated", iat: 1, exp: 4_102_444_800 };
    expect(await errorCode(verifier.verify(`${b64({ alg: "none" })}.${b64(payload)}.`))).toBe("UNAUTHENTICATED");
    const hs = await new SignJWT(payload).setProtectedHeader({ alg: "HS256", kid: "k1" }).sign(new TextEncoder().encode("secret-secret-secret-secret-1234"));
    expect(await errorCode(verifier.verify(hs))).toBe("UNAUTHENTICATED");
    expect(await errorCode(verifier.verify("garbage"))).toBe("UNAUTHENTICATED");
  });

  it("rejects a token signed by a different key that claims a known kid", async () => {
    const server = jwksServer(() => [jwk1]);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    expect(await errorCode(verifier.verify(await token(key2, "k1")))).toBe("UNAUTHENTICATED");
  });

  it("refetches the key set once for an unknown kid after the 30 s cooldown, and not again within it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.UTC(2026, 9, 5, 6, 0, 0);
    vi.setSystemTime(t0);
    let published = [jwk1];
    const server = jwksServer(() => published);
    const verifier = new JwtVerifier({ jwksUrl: JWKS_URL, issuer: ISSUER, fetchImpl: server.fetchImpl });
    await verifier.verify(await token(key1, "k1"));
    expect(server.calls).toHaveLength(1);

    // Within the cooldown an unknown kid does not trigger a refetch.
    vi.setSystemTime(t0 + 10_000);
    expect(await errorCode(verifier.verify(await token(key2, "k2")))).toBe("UNAUTHENTICATED");
    expect(server.calls).toHaveLength(1);

    // Key rotation: the new key is published; after the cooldown exactly one refetch finds it.
    published = [jwk1, jwk2];
    vi.setSystemTime(t0 + 31_000);
    expect((await verifier.verify(await token(key2, "k2"))).userId).toBe(SUB);
    expect(server.calls).toHaveLength(2);
    expect(await errorCode(verifier.verify(await token(key2, "k9")))).toBe("UNAUTHENTICATED");
    expect(server.calls).toHaveLength(2);
  });

  it("reports an unreachable or broken key endpoint as UPSTREAM_UNAVAILABLE, not as a bad token", async () => {
    const down = new JwtVerifier({
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: (async () => {
        throw new TypeError("network down");
      }) as unknown as typeof fetch,
    });
    expect(await errorCode(down.verify(await token(key1, "k1")))).toBe("UPSTREAM_UNAVAILABLE");
    const broken = new JwtVerifier({
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: (async () => new Response("oops", { status: 502 })) as unknown as typeof fetch,
    });
    expect(await errorCode(broken.verify(await token(key1, "k1")))).toBe("UPSTREAM_UNAVAILABLE");
  });
});

describe("bearerToken", () => {
  it("extracts a bearer token and rejects other schemes", () => {
    expect(bearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(bearerToken("bearer abc")).toBe("abc");
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken("Bearer a b")).toBeNull();
  });
});
