import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["ring-dev", "node"] },
  test: {
    projects: [
      {
        extends: true,
        test: { name: "service", include: ["test/**/*.spec.ts"] },
      },
      {
        extends: true,
        test: {
          name: "ring-api",
          include: ["src/ring/test/**/*.spec.ts"],
          setupFiles: ["./src/ring/test/setup.ts"],
        },
      },
    ],
  },
});
