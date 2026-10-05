import type { Env as WorkerEnv } from "../../src/env";

// Types for `env` and `exports` from "cloudflare:workers" in the Workers test runtime.
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_JWT_PRIVATE_JWK: string;
      TEST_JWKS: string;
    }
    interface GlobalProps {
      mainModule: typeof import("../../src/index");
      durableNamespaces: "GroupRide" | "UserQuota";
    }
  }
}
