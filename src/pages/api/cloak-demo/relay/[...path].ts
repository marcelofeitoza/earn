import type { NextApiRequest, NextApiResponse } from 'next';

/**
 * Same-origin proxy to the local Cloak relay, for the demo only — see
 * `../rpc.ts` for why the browser does not call it directly.
 *
 * Forwards path and method verbatim so the SDK's relay client works
 * unmodified: `/transact`, `/commitments`, `/health` and `/viewing-key/*` all
 * pass through untouched, including the request-auth fields v3 requires.
 */
const RELAY_URL = process.env.CLOAK_DEMO_RELAY_URL ?? 'http://127.0.0.1:5500';

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } };

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (process.env.NEXT_PUBLIC_CLOAK_DEMO !== '1') {
    return res.status(404).json({ error: 'not found' });
  }

  const segments = req.query.path;
  const path = Array.isArray(segments) ? segments.join('/') : (segments ?? '');
  const query = req.url?.includes('?')
    ? req.url.slice(req.url.indexOf('?'))
    : '';
  const target = `${RELAY_URL}/${path}${query}`;

  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: { 'content-type': 'application/json' },
      body:
        req.method === 'GET' || req.method === 'HEAD'
          ? undefined
          : JSON.stringify(req.body ?? {}),
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader(
      'content-type',
      upstream.headers.get('content-type') ?? 'application/json',
    );
    return res.send(text);
  } catch (error) {
    return res.status(502).json({
      error: 'relay unreachable',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}
