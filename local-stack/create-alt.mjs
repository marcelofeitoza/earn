// Recreate the relay's v0 lookup table on a fresh ledger.
//
// RELAY_TX_ALT_ADDRESSES pins a table that does not exist on mainnet and cannot
// survive `--reset`, and the relay fails closed at startup when it is missing.
// The relay never creates or extends a table itself (by design), so the stack
// has to provide one holding the union it validates in required_alt_addresses().
import fs from 'node:fs';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import {
  Connection, Keypair, PublicKey, Transaction,
  AddressLookupTableProgram, SystemProgram, ComputeBudgetProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY,
  sendAndConfirmTransaction,
} from '@solana/web3.js';

import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SP = path.dirname(fileURLToPath(import.meta.url));
const conn = new Connection('http://127.0.0.1:8899', 'confirmed');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${SP}/.local/range-signer.json`, 'utf8'))));
const PROGRAM = new PublicKey('zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW');
const MINTS = [
  new PublicKey('So11111111111111111111111111111111111111112'),
  new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
];
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const ED25519 = new PublicKey('Ed25519SigVerify111111111111111111111111111');
const ALT_PROGRAM = new PublicKey('AddressLookupTab1e1111111111111111111111111');

const required = [
  PROGRAM, SystemProgram.programId, TOKEN, ATA, ALT_PROGRAM,
  ComputeBudgetProgram.programId, ED25519,
  SYSVAR_INSTRUCTIONS_PUBKEY, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY,
];
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
for (const mint of MINTS) {
  required.push(mint);
  for (const seed of ['pool', 'treasury', 'merkle_tree', 'vault_authority', 'pool_config', 'pool_authority']) {
    required.push(pda([Buffer.from(seed), mint.toBuffer()]));
  }
  // The vault and treasury token accounts are required too, not just their PDAs.
  for (const seed of ['vault_authority', 'treasury']) {
    required.push(getAssociatedTokenAddressSync(mint, pda([Buffer.from(seed), mint.toBuffer()]), true));
  }
}
const addresses = [...new Map(required.map((k) => [k.toBase58(), k])).values()];

const slot = await conn.getSlot('finalized');
const [createIx, table] = AddressLookupTableProgram.createLookupTable({
  authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot,
});
await sendAndConfirmTransaction(conn, new Transaction().add(createIx), [payer], { commitment: 'confirmed' });
for (let i = 0; i < addresses.length; i += 20) {
  await sendAndConfirmTransaction(conn, new Transaction().add(
    AddressLookupTableProgram.extendLookupTable({
      payer: payer.publicKey, authority: payer.publicKey, lookupTable: table,
      addresses: addresses.slice(i, i + 20),
    })), [payer], { commitment: 'confirmed' });
}
// A table is only usable one slot after the extension that filled it.
while ((await conn.getSlot('confirmed')) <= slot + 2) await new Promise((r) => setTimeout(r, 400));
fs.writeFileSync(`${SP}/alt.txt`, table.toBase58());
console.log('ALT', table.toBase58(), 'addresses', addresses.length);
