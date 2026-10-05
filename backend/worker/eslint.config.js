// @ts-check
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", ".wrangler/**", "dist/**"] },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      // Research P2: timers keep a Durable Object from hibernating (wall-clock billing).
      "no-restricted-globals": [
        "error",
        { name: "setTimeout", message: "Use alarms or piggybacked ticks: timers block hibernation." },
        { name: "setInterval", message: "Use alarms or piggybacked ticks: timers block hibernation." },
      ],
      // Research P14: production runs without nodejs_compat.
      "no-restricted-imports": ["error", { patterns: [{ group: ["node:*"], message: "No Node.js modules in the Worker." }] }],
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
