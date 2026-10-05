import { defineConfig } from "vitest/config";

// Pure modules (validation, drift, presence, backlog, JWT, presign, FCM, …) run in Node.
export default defineConfig({
  test: {
    name: "unit",
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
  },
});
