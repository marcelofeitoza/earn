import { describe, expect, it } from 'vitest';

import { isRelayCacheLagError } from './relayErrors';

/**
 * `withRelayCacheRetry` used to retry ANY failure 6 times with a 5s gap, so a
 * misconfigured relay URL cost 30 seconds of spinner before surfacing. Only
 * genuine "cache hasn't caught up" responses are worth waiting on.
 */
describe('isRelayCacheLagError', () => {
  it('recognises the relay cache-lag responses', () => {
    expect(
      isRelayCacheLagError(new Error('Relay returned non-canonical tree')),
    ).toBe(true);
    expect(
      isRelayCacheLagError(new Error('missing_prefix in commitments')),
    ).toBe(true);
    expect(
      isRelayCacheLagError(new Error('Request failed with status 503')),
    ).toBe(true);
  });

  it('treats an empty relay cache as lag', () => {
    // Observed against a local relay: it answers this while its sync job has
    // not yet absorbed a deposit that is already on chain. Narrowing the retry
    // without this made a resume straight after a shield fail outright.
    expect(
      isRelayCacheLagError(new Error('Relay returned no commitments')),
    ).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isRelayCacheLagError(new Error('NON-CANONICAL'))).toBe(true);
  });

  it('does NOT retry configuration or client errors', () => {
    expect(isRelayCacheLagError(new Error('fetch failed'))).toBe(false);
    expect(isRelayCacheLagError(new Error('Invalid URL'))).toBe(false);
    expect(
      isRelayCacheLagError(new Error('Request failed with status 404')),
    ).toBe(false);
    expect(isRelayCacheLagError(new Error('Unauthorized'))).toBe(false);
  });

  it('handles non-Error throwables', () => {
    expect(isRelayCacheLagError('503 Service Unavailable')).toBe(true);
    expect(isRelayCacheLagError(null)).toBe(false);
    expect(isRelayCacheLagError(undefined)).toBe(false);
  });
});
