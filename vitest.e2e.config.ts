import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Local end-to-end suite. Runs the REAL Cloak modules (no mocks) against a
 * surfpool mainnet fork plus a locally-running relay, using a plain Solana
 * `Keypair` as the signer — which is possible only because every orchestrator
 * takes an injected store and a `CloakSigner` shape rather than reaching for
 * Privy or `window`.
 *
 * Separate from `vitest.config.ts` so `pnpm test` stays hermetic: this suite
 * needs a chain, a relay, and network access to fetch circuits, and a single
 * proving run takes tens of seconds.
 *
 * Prerequisites — see CLOAK_MERGE_CHECKLIST.md § 3.4:
 *
 *  1. A chain with NO prior history for the shield-pool program. Use
 *     `solana-test-validator --reset --bpf-program <PROGRAM_ID> <shield_pool.so>`;
 *     a surfpool mainnet fork does NOT work, because it carries the program's
 *     old pre-closure mainnet transactions and the relay re-derives its
 *     commitment cache from chain history every pass, so it ingests stale
 *     commitments, sees local > chain, and loops forever resetting.
 *  2. Pool init: `npm run init:localnet` (+ `alt:localnet`) from programs/.
 *  3. Relay postgres, then the relay itself pointed at that RPC and program.
 *  4. Circuits matching the deployed program's vkey, served over HTTP, with
 *     `CLOAK_SKIP_CIRCUIT_INTEGRITY_CHECK=1`.
 *
 * ⚠️ `setCircuitsPath()` is a no-op in @cloak.dev/sdk 0.1.8 (see §6 of the
 * checklist), so pointing the SDK at locally-served circuits currently
 * requires a one-line local patch to `resolveCircuitsUrl` in the installed
 * SDK. That patch is deliberately NOT committed; without it this suite proves
 * against the published circuits only, which will not match a
 * locally-built program.
 */
export default defineConfig({
  test: {
    include: ['src/features/wallet/cloak/**/*.e2e.test.ts'],
    environment: 'node',
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
});
