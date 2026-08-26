'use client';

import { type Connection, LAMPORTS_PER_SOL, type PublicKey } from '@solana/web3.js';
import { CheckCircle2, Copy, RefreshCw, XCircle } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/utils/cn';

import { getCloakConfig } from '../config';
import { fundDemoWalletWithUsdc } from './faucet';
import { type DemoAssets } from './useDemoAssets';

/**
 * Live status of the local stack, beside the demo.
 *
 * The point of this panel is credibility: a private-withdrawal demo is only
 * interesting if the audience can see it is settling against a real program
 * rather than a scripted animation. So it reports what is actually reachable -
 * validator slot, relay health, the program id being used - and offers a faucet
 * for the demo wallet.
 */

type Health = 'checking' | 'ok' | 'down';

interface Props {
  connection: Connection;
  wallet: PublicKey | null;
  assets: DemoAssets;
  onOpenWallet: () => void;
  onReset: () => void;
}

export function DemoStackPanel({
  connection,
  wallet,
  assets,
  onOpenWallet,
  onReset,
}: Props) {
  const config = getCloakConfig();
  const [slot, setSlot] = useState<number | null>(null);
  const [rpc, setRpc] = useState<Health>('checking');
  const [relay, setRelay] = useState<Health>('checking');
  const [funding, setFunding] = useState(false);
  const [fundingUsdc, setFundingUsdc] = useState(false);
  const [copied, setCopied] = useState(false);
  // Surfaced, never swallowed: a silent faucet failure is indistinguishable
  // from a broken demo in front of an audience.
  const [problem, setProblem] = useState<string | null>(null);

  const poll = useCallback(async () => {
    try {
      setSlot(await connection.getSlot('confirmed'));
      setRpc('ok');
    } catch {
      setRpc('down');
    }
    try {
      const res = await fetch(`${config.relayUrl}/health`);
      const body = (await res.json()) as { status?: string };
      setRelay(body.status === 'ok' ? 'ok' : 'down');
    } catch {
      setRelay('down');
    }
  }, [connection, config.relayUrl]);

  useEffect(() => {
    void poll();
    const id = setInterval(poll, 5000);
    return () => clearInterval(id);
  }, [poll]);

  /**
   * Airdrops SOL for gas — the shield leg's fee payer is the depositor.
   *
   * Confirms by polling the balance rather than `confirmTransaction`: the
   * blockhash-based confirmation raced the airdrop on a fast local validator
   * and threw `TransactionExpiredBlockheightExceededError` even though the
   * lamports had landed.
   */
  const fund = useCallback(async () => {
    if (!wallet) return;
    setFunding(true);
    setProblem(null);
    try {
      const before = await connection.getBalance(wallet, 'confirmed');
      await connection.requestAirdrop(wallet, 2 * LAMPORTS_PER_SOL);
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 700));
        if ((await connection.getBalance(wallet, 'confirmed')) > before) break;
      }
      assets.refresh();
    } catch (error) {
      setProblem(
        `SOL airdrop failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setFunding(false);
    }
  }, [connection, wallet, assets]);

  /** Local USDC faucet — the demo wallet is browser-generated, so it cannot be seeded at genesis. */
  const fundUsdc = useCallback(async () => {
    if (!wallet) return;
    setFundingUsdc(true);
    setProblem(null);
    try {
      await fundDemoWalletWithUsdc(connection, wallet);
      assets.refresh();
    } catch (error) {
      setProblem(
        `USDC faucet failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setFundingUsdc(false);
    }
  }, [connection, wallet, assets]);

  const Row = ({ label, state, detail }: { label: string; state: Health; detail?: string }) => (
    <div className="flex items-center justify-between gap-2 py-1.5">
      <span className="text-xs text-slate-500">{label}</span>
      <span className="flex items-center gap-1.5">
        {detail && (
          <span className="font-mono text-[11px] text-slate-400">{detail}</span>
        )}
        {state === 'ok' ? (
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
        ) : state === 'down' ? (
          <XCircle className="h-3.5 w-3.5 text-red-500" />
        ) : (
          <RefreshCw className="h-3.5 w-3.5 animate-spin text-slate-300" />
        )}
      </span>
    </div>
  );

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
          Local stack
        </p>
        <button
          type="button"
          onClick={() => void poll()}
          className="text-slate-400 hover:text-slate-600"
          aria-label="Refresh status"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="mt-2 divide-y divide-slate-100">
        <Row label="Validator" state={rpc} detail={slot ? `slot ${slot}` : undefined} />
        <Row label="Cloak relay" state={relay} detail="v3 rehearsal" />
      </div>

      <div className="mt-3 space-y-1 border-t border-slate-100 pt-3">
        <p className="text-[11px] text-slate-400">Program</p>
        <p className="font-mono text-[10px] break-all text-slate-600">
          {config.programId}
        </p>
      </div>

      <div className="mt-3 space-y-1">
        <p className="text-[11px] text-slate-400">Demo wallet</p>
        <button
          type="button"
          className="flex w-full items-start gap-1 text-left"
          onClick={() => {
            if (!wallet) return;
            void navigator.clipboard?.writeText(wallet.toBase58());
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          <span className="font-mono text-[10px] break-all text-slate-600">
            {wallet ? wallet.toBase58() : 'generating…'}
          </span>
          <Copy className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />
        </button>
        {copied && <p className="text-[10px] text-emerald-600">Copied</p>}
      </div>

      <div className="mt-4 space-y-2">
        <Button className="w-full" onClick={onOpenWallet}>
          Open wallet
        </Button>
        <div className="flex gap-2">
          <Button
            variant="outline"
            className="flex-1 text-xs"
            onClick={() => void fund()}
            disabled={funding || !wallet}
          >
            {funding ? 'Funding…' : 'Airdrop 2 SOL'}
          </Button>
          <Button
            variant="outline"
            className="flex-1 text-xs"
            onClick={() => void fundUsdc()}
            disabled={fundingUsdc || !wallet}
          >
            {fundingUsdc ? 'Sending…' : '+500 USDC'}
          </Button>
        </div>
        <Button
          variant="ghost"
          className={cn('w-full text-xs text-slate-500')}
          onClick={onReset}
        >
          New demo wallet
        </Button>
        {problem && (
          <p className="rounded border border-red-100 bg-red-50 px-2 py-1.5 text-[10px] leading-relaxed break-words text-red-700">
            {problem}
          </p>
        )}
        <p className="text-[10px] leading-relaxed text-slate-400">
          SOL pays the shield transaction&apos;s own fee; USDC is what gets
          withdrawn privately. Both faucets run against the local validator.
        </p>
      </div>
    </div>
  );
}
