import { defineConfig } from 'vitest/config';

try {
  process.loadEnvFile(new URL('../../.env', import.meta.url));
} catch {
  // CI sets the variables directly.
}

const url = process.env.TEST_DATABASE_URL;
// The suite wipes its database, so it refuses to run against anything not named *_test.
if (!url || !new URL(url).pathname.endsWith('_test'))
  throw new Error('Set TEST_DATABASE_URL to a disposable database whose name ends in _test.');

export default defineConfig({
  test: {
    env: { DATABASE_URL: url, NODE_ENV: 'test' },
    globalSetup: './test/global-setup.ts',
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
