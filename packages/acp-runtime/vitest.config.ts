// Node pool: these tests spawn a real child process (the mock ACP agent).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    pool: "forks",
    // Named *.node-test.ts so the repo-root vitest (workerd pool) never picks them up.
    include: ["test/**/*.node-test.ts"],
    testTimeout: 20_000,
  },
});
