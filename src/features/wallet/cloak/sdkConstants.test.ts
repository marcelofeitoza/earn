import { describe, expect, it } from 'vitest';

import { assertCloakSdkConstants } from './sdkConstants';

/**
 * `config.ts` mirrors four `@cloak.dev/sdk` constants plus the wSOL mint
 * rather than importing them, to keep the proving stack out of every page's
 * bundle. `assertCloakSdkConstants()` is the runtime guard against those
 * mirrors drifting - but in production it only runs on SDK code paths, which
 * means a wrong mirror would go unnoticed until someone actually moved funds.
 *
 * This test executes the guard against the real installed SDK, so a version
 * bump that changes a fee constant fails CI instead of mispricing a withdraw.
 * It is the one place the mirroring is genuinely verified.
 */
describe('SDK constant mirroring', () => {
  it('matches the installed @cloak.dev/sdk', () => {
    expect(() => assertCloakSdkConstants()).not.toThrow();
  });
});
