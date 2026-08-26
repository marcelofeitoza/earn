import type { NextApiRequest, NextApiResponse } from 'next';

/**
 * Same-origin proxy to the local Solana validator, for the Cloak demo only.
 *
 * The browser talking to `127.0.0.1:8899` directly needs a CSP exception and a
 * permissive CORS policy on the validator, and is still subject to the
 * browser's private-network rules — which is exactly what made the demo's
 * status checks hang. Proxying keeps every request same-origin, so none of
 * that applies.
 *
 * Refuses to run unless `NEXT_PUBLIC_CLOAK_DEMO=1`: an open JSON-RPC forwarder
 * is not something to leave reachable in any other build.
 */
const RPC_URL = process.env.CLOAK_DEMO_RPC_URL ?? 'http://127.0.0.1:8899';

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (process.env.NEXT_PUBLIC_CLOAK_DEMO !== '1') {
    return res.status(404).json({ error: 'not found' });
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'method not allowed' });
  }
  try {
    const upstream = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req.body),
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('content-type', 'application/json');
    return res.send(text);
  } catch (error) {
    return res.status(502).json({
      error: 'validator unreachable',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}
