import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 20_000,
    poolOptions: {
      forks: { maxForks: 4 },
      threads: { maxThreads: 4 }
    }
  }
});
