import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Unit tests for the framework-free half of the Cloak feature: the pure
 * codecs, store reducers, fee/scan arithmetic, and config validation.
 *
 * Deliberately scoped to `*.test.ts` under `src/features/wallet/cloak/` and
 * running in Node with no DOM, no React, and no RPC. Everything covered here
 * was written to be testable without a wallet, a relay, or a validator, which
 * is exactly why those modules take injected stores and plain values instead
 * of reaching for `window`. Anything needing a browser, a signer, or chain
 * state is out of scope and is covered by the manual matrix in
 * `CLOAK_MERGE_CHECKLIST.md` instead.
 */
export default defineConfig({
  test: {
    // Widened past `cloak/` when the withdrawal work grew helpers that live
    // beside the rest of the wallet feature rather than inside Cloak's own
    // module (`utils/explorer.ts`, for one).
    include: ['src/features/wallet/**/*.test.ts'],
    // `*.e2e.test.ts` also matches the include glob, but those need a running
    // surfpool + relay. Excluding them keeps `pnpm test` hermetic; they run
    // via `pnpm test:e2e` (vitest.e2e.config.ts).
    exclude: ['**/*.e2e.test.ts', '**/node_modules/**'],
    environment: 'node',
  },
  resolve: {
    alias: { '@': resolve(__dirname, 'src') },
  },
});
