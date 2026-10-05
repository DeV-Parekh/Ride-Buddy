import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Keys are generated once per run in Node and handed to the Workers runtime as bindings, so
// every test file (and the Worker's per-isolate JWKS cache) sees the same signing key.
const jwtKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwtPrivateJwk = { ...jwtKeys.privateKey.export({ format: "jwk" }), kid: "test-key-1", alg: "ES256" };
const jwtPublicJwk = { ...jwtKeys.publicKey.export({ format: "jwk" }), kid: "test-key-1", alg: "ES256", use: "sig" };
const fcmKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          SUPABASE_URL: "https://supabase.test",
          SUPABASE_SECRET_KEY: "sb_secret_test",
          SUPABASE_JWKS_URL: "https://supabase.test/auth/v1/.well-known/jwks.json",
          SUPABASE_JWT_ISSUER: "https://supabase.test/auth/v1",
          R2_ACCESS_KEY_ID: "test-access-key",
          R2_SECRET_ACCESS_KEY: "test-secret-key",
          R2_ACCOUNT_ID: "testaccount",
          R2_BUCKET: "ride-buddy-raw",
          FCM_PROJECT_ID: "ride-buddy-test",
          FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
            client_email: "push@ride-buddy-test.iam.gserviceaccount.com",
            private_key: fcmKeys.privateKey.export({ format: "pem", type: "pkcs8" }),
            token_uri: "https://oauth2.googleapis.com/token",
          }),
          API_PUBLIC_HOST: "api.test",
          TEST_JWT_PRIVATE_JWK: JSON.stringify(jwtPrivateJwk),
          TEST_JWKS: JSON.stringify({ keys: [jwtPublicJwk] }),
        },
      },
    }),
  ],
  test: {
    name: "workers",
    include: ["test/workers/**/*.test.ts"],
    setupFiles: ["./test/workers/setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
