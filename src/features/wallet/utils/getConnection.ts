import { createSolanaRpc, type Rpc, type SolanaRpcApi } from '@solana/kit';

import { rpcEndpoint } from './rpcEndpoint';

export type SolanaRpc = Rpc<SolanaRpcApi>;

let rpcInstance: SolanaRpc | null = null;

export function getRpc(): SolanaRpc {
  if (!rpcInstance) {
    rpcInstance = createSolanaRpc(rpcEndpoint());
  }
  return rpcInstance;
}
