import type { GroupRide } from "./group/GroupRide";
import type { UserQuota } from "./quota/UserQuota";

/** Worker bindings, vars and secrets (CONTRACTS §8; see README.md). */
export interface Env {
  GROUP_RIDE: DurableObjectNamespace<GroupRide>;
  /** Per-user daily quotas for group-ride creation and raw uploads (src/quota/UserQuota.ts). */
  USER_QUOTA: DurableObjectNamespace<UserQuota>;
  RAW_BUCKET: R2Bucket;
  /** Optional Workers Rate Limiting binding; falls back to an in-memory bucket when absent. */
  HTTP_RATE_LIMITER?: RateLimit;

  DO_LOCATION_HINT?: string;

  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY: string;
  SUPABASE_JWKS_URL: string;
  SUPABASE_JWT_ISSUER: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_ACCOUNT_ID: string;
  R2_BUCKET: string;
  FCM_PROJECT_ID?: string;
  FCM_SERVICE_ACCOUNT_JSON?: string;
  API_PUBLIC_HOST: string;
}
