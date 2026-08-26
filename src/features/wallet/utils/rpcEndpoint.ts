/**
 * The RPC endpoints, resolved from env.
 *
 * `NEXT_PUBLIC_RPC_URL` is conventionally stored without a scheme (e.g.
 * `rpc.helius.xyz/...`) and prefixed with `https://` at each call site. That is
 * right for a hosted RPC and wrong for one reached any other way — a local
 * validator is plain `http` on loopback and has no certificate. Honouring a
 * scheme when the value already carries one leaves production byte-identical
 * while letting such an endpoint be addressed at all.
 */
export function rpcEndpoint(): string {
  const raw = process.env.NEXT_PUBLIC_RPC_URL ?? '';
  return /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/**
 * Websocket endpoint for subscriptions.
 *
 * `Connection` otherwise derives `wss://<host>` from the RPC URL, which is
 * wrong whenever RPC is reached over a path that carries no websocket — a local
 * validator behind an HTTP proxy, for instance. Without a usable subscription,
 * `confirmTransaction` degrades to polling and routinely loses the race against
 * blockhash expiry, reporting transactions that in fact landed as failures.
 */
export function rpcWsEndpoint(): string | undefined {
  const raw = process.env.NEXT_PUBLIC_RPC_WS_URL?.trim();
  return raw ? raw : undefined;
}
