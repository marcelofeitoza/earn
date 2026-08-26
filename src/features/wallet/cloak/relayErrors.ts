/**
 * Recognises the relay's "my commitment cache hasn't caught up yet" response.
 *
 * `buildMerkleTreeFromRelay` surfaces that as an HTTP 503 carrying
 * "non-canonical" or "missing_prefix"; everything else it can throw (a bad
 * relay URL, a 4xx, a DNS failure, a malformed response) is a real error that
 * more waiting will not fix. `withRelayCacheRetry` (`privateWithdraw.ts`)
 * originally retried every failure 6 times with a 5s gap, which meant a
 * misconfigured `NEXT_PUBLIC_CLOAK_RELAY_URL` cost the user 30 seconds of
 * spinner before admitting the URL was wrong.
 *
 * Lives in its own `@cloak.dev/sdk`-free module so it can be unit-tested
 * without loading the proving stack.
 */
export function isRelayCacheLagError(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    message.includes('non-canonical') ||
    message.includes('missing_prefix') ||
    message.includes('missing prefix') ||
    // An empty cache is lag too: the relay answers "returned no commitments"
    // when its sync job has not yet absorbed a deposit that is already on
    // chain. Verified against a local relay — omitting this made a resume
    // immediately after a shield fail outright instead of waiting the sync
    // out, which is precisely the case the retry exists for.
    message.includes('no commitments') ||
    // `resolveUtxoLeafIndex` throws this when the relay tree does not yet
    // contain a commitment that is already on chain — the same lag, seen one
    // layer up.
    message.includes("not found in the pool's commitment tree") ||
    // The SDK stringifies the status into the message for relay failures;
    // a bare 503 without one of the markers above is still the relay telling
    // us it is not ready, which is exactly the retryable case.
    message.includes('503')
  );
}
