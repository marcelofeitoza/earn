import { afterEach, describe, expect, it } from 'vitest';

import { explorerTxUrl } from './explorer';

const SIG = '4pM2jRoUqQDaiKHm';
const rpc = process.env.NEXT_PUBLIC_RPC_URL;
const cluster = process.env.NEXT_PUBLIC_PAYMENT_CLUSTER;

afterEach(() => {
  process.env.NEXT_PUBLIC_RPC_URL = rpc;
  process.env.NEXT_PUBLIC_PAYMENT_CLUSTER = cluster;
});

describe('explorerTxUrl', () => {
  it('keeps the plain mainnet Solscan link for a hosted RPC', () => {
    process.env.NEXT_PUBLIC_RPC_URL = 'rpc.helius.xyz/?api-key=x';
    delete process.env.NEXT_PUBLIC_PAYMENT_CLUSTER;

    expect(explorerTxUrl(SIG)).toEqual({
      url: `https://solscan.io/tx/${SIG}`,
      label: 'View on Solscan',
    });
  });

  it('does not append a cluster for mainnet', () => {
    process.env.NEXT_PUBLIC_RPC_URL = 'rpc.helius.xyz';
    process.env.NEXT_PUBLIC_PAYMENT_CLUSTER = 'mainnet-beta';

    expect(explorerTxUrl(SIG).url).toBe(`https://solscan.io/tx/${SIG}`);
  });

  it('appends a non-mainnet cluster', () => {
    process.env.NEXT_PUBLIC_RPC_URL = 'api.devnet.solana.com';
    process.env.NEXT_PUBLIC_PAYMENT_CLUSTER = 'devnet';

    expect(explorerTxUrl(SIG).url).toBe(
      `https://solscan.io/tx/${SIG}?cluster=devnet`,
    );
  });

  // Solscan cannot index a private ledger, so a mainnet link there is a dead
  // end that reads as a failed payout.
  it('sends a loopback RPC to Solana Explorer on a custom cluster', () => {
    process.env.NEXT_PUBLIC_RPC_URL = 'http://localhost:3005/api/cloak-demo/rpc';

    const { url, label } = explorerTxUrl(SIG);
    const parsed = new URL(url);

    expect(parsed.origin + parsed.pathname).toBe(
      `https://explorer.solana.com/tx/${SIG}`,
    );
    expect(parsed.searchParams.get('cluster')).toBe('custom');
    expect(parsed.searchParams.get('customUrl')).toBe(
      'http://localhost:3005/api/cloak-demo/rpc',
    );
    expect(label).toBe('View on Solana Explorer');
  });

  it('treats 127.0.0.1 as loopback too', () => {
    process.env.NEXT_PUBLIC_RPC_URL = 'http://127.0.0.1:8899';
    expect(explorerTxUrl(SIG).url).toContain('explorer.solana.com');
  });
});
