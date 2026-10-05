/**
 * Supabase access-token verification (CONTRACTS §9, research §1.6).
 *
 * Tokens are ES256/RS256 JWTs signed with Supabase's asymmetric signing keys and verified
 * offline against the project's JWKS. jose's remote key set caches the JWKS for 10 min, and
 * an unknown `kid` triggers at most one refetch per 30 s, which is exactly the contract.
 */
import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTPayload } from "jose";
import { clock } from "../lib/clock";
import { ApiError } from "../lib/errors";
import { isUuid } from "../lib/uuid";

export interface AuthUser {
  userId: string;
  /** Token expiry, epoch seconds. */
  tokenExp: number;
  /** Name from the Google profile (user_metadata), if present. */
  displayName: string | null;
}

export interface JwtVerifierOptions {
  jwksUrl: string;
  issuer: string;
  /** Overridable for tests; defaults to global fetch with edge caching. */
  fetchImpl?: typeof fetch;
}

const CLOCK_TOLERANCE_S = 30;

export class JwtVerifier {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly options: JwtVerifierOptions) {
    const fetchImpl =
      options.fetchImpl ??
      ((url: string, init: RequestInit) =>
        // Cache the JWKS at the edge for 5 min too, so a cold isolate rarely reaches Supabase.
        fetch(url, { ...init, cf: { cacheTtl: 300, cacheEverything: true } } as RequestInit));
    this.jwks = createRemoteJWKSet(new URL(options.jwksUrl), {
      cacheMaxAge: 600_000,
      cooldownDuration: 30_000,
      timeoutDuration: 5_000,
      [customFetch]: fetchImpl as never,
    });
  }

  async verify(token: string): Promise<AuthUser> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.jwks, {
        issuer: this.options.issuer,
        audience: "authenticated",
        algorithms: ["ES256", "RS256"],
        clockTolerance: CLOCK_TOLERANCE_S,
        currentDate: new Date(clock.now()),
        requiredClaims: ["sub", "exp", "iat", "role"],
      }));
    } catch (error) {
      throw mapVerifyError(error);
    }
    if (payload.role !== "authenticated") throw unauthenticated("token role is not authenticated");
    if (payload.is_anonymous === true) throw unauthenticated("anonymous sessions are not allowed");
    const sub = typeof payload.sub === "string" ? payload.sub.toLowerCase() : "";
    if (!isUuid(sub)) throw unauthenticated("token subject is not a user id");
    return { userId: sub, tokenExp: payload.exp!, displayName: profileName(payload) };
  }
}

function profileName(payload: JWTPayload): string | null {
  const metadata = payload.user_metadata;
  if (typeof metadata !== "object" || metadata === null) return null;
  const record = metadata as Record<string, unknown>;
  const name = record.full_name ?? record.name;
  return typeof name === "string" && name.trim() ? name : null;
}

function unauthenticated(message: string): ApiError {
  return new ApiError("UNAUTHENTICATED", message);
}

function mapVerifyError(error: unknown): ApiError {
  if (error instanceof errors.JWTExpired) return new ApiError("TOKEN_EXPIRED", "access token has expired");
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) {
    return new ApiError("UPSTREAM_UNAVAILABLE", "signing keys are unavailable");
  }
  if (error instanceof errors.JOSEError) {
    // Failure to download or parse the key set is an upstream problem, not a bad token.
    if (error.code === "ERR_JOSE_GENERIC" && /JSON Web Key Set/i.test(error.message)) {
      return new ApiError("UPSTREAM_UNAVAILABLE", "signing keys are unavailable");
    }
    return unauthenticated("access token is invalid");
  }
  if (error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) {
    return new ApiError("UPSTREAM_UNAVAILABLE", "signing keys are unavailable");
  }
  return unauthenticated("access token is invalid");
}

/** Extracts the bearer token from an Authorization header value. */
export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]+)\s*$/i.exec(header);
  return match ? match[1]! : null;
}

const verifiers = new Map<string, JwtVerifier>();

/** One verifier (and so one JWKS cache) per isolate and configuration. */
export function verifierFor(jwksUrl: string, issuer: string): JwtVerifier {
  const key = `${jwksUrl}\n${issuer}`;
  let verifier = verifiers.get(key);
  if (!verifier) {
    verifier = new JwtVerifier({ jwksUrl, issuer });
    verifiers.set(key, verifier);
  }
  return verifier;
}
