import { rpcEndpoint } from './rpcEndpoint';

export interface ExplorerLink {
  readonly url: string;
  /** Names the explorer actually linked to, so the button can't lie. */
  readonly label: string;
}

const LOOPBACK = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i;

/**
 * Where to view a transaction, for the cluster this build actually talks to.
 *
 * A hardcoded `solscan.io/tx/<sig>` is a mainnet link. Follow it after a
 * withdrawal on any other cluster and you get "transaction not found", which
 * reads as a failed payout rather than a wrong link.
 *
 * Local validators need a different explorer entirely: Solscan cannot index a
 * private ledger, while Solana Explorer's `cluster=custom` fetches over RPC
 * from the viewer's own browser, which can reach loopback.
 */
export function explorerTxUrl(signature: string): ExplorerLink {
  const rpc = rpcEndpoint();

  if (LOOPBACK.test(rpc)) {
    const params = new URLSearchParams({ cluster: 'custom', customUrl: rpc });
    return {
      url: `https://explorer.solana.com/tx/${signature}?${params.toString()}`,
      label: 'View on Solana Explorer',
    };
  }

  // Matches the convention the sponsor dashboard already uses. Omitted for
  // mainnet so the production link stays exactly what it was.
  const cluster = process.env.NEXT_PUBLIC_PAYMENT_CLUSTER?.trim();
  const suffix =
    cluster && !/^mainnet(-beta)?$/i.test(cluster)
      ? `?cluster=${encodeURIComponent(cluster)}`
      : '';

  return {
    url: `https://solscan.io/tx/${signature}${suffix}`,
    label: 'View on Solscan',
  };
}
