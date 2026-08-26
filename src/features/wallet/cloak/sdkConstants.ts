import {
  FIXED_FEE_LAMPORTS as SDK_FIXED_FEE_LAMPORTS,
  MIN_DEPOSIT_LAMPORTS as SDK_MIN_DEPOSIT_LAMPORTS,
  NATIVE_SOL_MINT as SDK_NATIVE_SOL_MINT,
  VARIABLE_FEE_DENOMINATOR as SDK_VARIABLE_FEE_DENOMINATOR,
  VARIABLE_FEE_NUMERATOR as SDK_VARIABLE_FEE_NUMERATOR,
} from '@cloak.dev/sdk';

import {
  FIXED_FEE_LAMPORTS,
  MIN_DEPOSIT_LAMPORTS,
  VARIABLE_FEE_DENOMINATOR,
  VARIABLE_FEE_NUMERATOR,
  WSOL_MINT,
} from './config';

/**
 * Drift guard for the protocol constants mirrored in `config.ts`.
 *
 * `config.ts` deliberately does NOT import `@cloak.dev/sdk` (see its module
 * comment - doing so drags the whole proving stack into every page's bundle),
 * so its copies could go stale on an SDK bump without anything failing to
 * compile. This module lives on the SDK side of that boundary and compares the
 * two, so a mismatch is caught the first time a real Cloak operation runs
 * rather than silently mispricing a withdraw.
 *
 * ⚠️ COVERAGE LIMIT. The SDK exports only the NATIVE SOL half of the fee model
 * (`FIXED_FEE_LAMPORTS`, `MIN_DEPOSIT_LAMPORTS`, and the shared variable rate).
 * It exports nothing for the SPL pools, so `DEFAULT_SPL_FIXED_FEE_RAW_UNITS`
 * and `MIN_DEPOSIT_SPL_BASE_UNITS` are mirrored from
 * `shield-pool/src/constants.rs` with NO automated check behind them. If the
 * SPL defaults move, this guard stays green and the USDC fee estimate silently
 * drifts. `splFee.e2e.test.ts` asserts the real charge on chain, which is the
 * only thing that actually covers them.
 *
 * Throws (rather than warns) because every caller is a code path about to move
 * user funds using these exact numbers.
 */
let checked = false;

export function assertCloakSdkConstants(): void {
  if (checked) return;

  const mismatches: string[] = [];
  const compare = (name: string, mirrored: bigint, sdk: number) => {
    if (mirrored !== BigInt(sdk)) {
      mismatches.push(`${name}: mirrored ${mirrored}, SDK ${sdk}`);
    }
  };

  compare('FIXED_FEE_LAMPORTS', FIXED_FEE_LAMPORTS, SDK_FIXED_FEE_LAMPORTS);
  compare(
    'VARIABLE_FEE_NUMERATOR',
    VARIABLE_FEE_NUMERATOR,
    SDK_VARIABLE_FEE_NUMERATOR,
  );
  compare(
    'VARIABLE_FEE_DENOMINATOR',
    VARIABLE_FEE_DENOMINATOR,
    SDK_VARIABLE_FEE_DENOMINATOR,
  );
  compare(
    'MIN_DEPOSIT_LAMPORTS',
    MIN_DEPOSIT_LAMPORTS,
    SDK_MIN_DEPOSIT_LAMPORTS,
  );
  if (!WSOL_MINT.equals(SDK_NATIVE_SOL_MINT)) {
    mismatches.push(
      `NATIVE_SOL_MINT: mirrored ${WSOL_MINT.toBase58()}, SDK ${SDK_NATIVE_SOL_MINT.toBase58()}`,
    );
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Cloak constants in config.ts have drifted from @cloak.dev/sdk (${mismatches.join('; ')}). ` +
        'Update config.ts to match the SDK before running any Cloak operation.',
    );
  }

  checked = true;
}
