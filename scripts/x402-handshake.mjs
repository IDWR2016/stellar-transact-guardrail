// x402 handshake proof: unpaid request -> 402 + PAYMENT-REQUIRED, then a
// paying client (agent-1 test wallet as buyer) -> 200 + settlement into vault.
import { writeFileSync } from 'node:fs';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { createEarnApp } from './earn-server.mjs';
import { loadKeypair, loadState, read, addr, USDC_SAC } from './lib.mjs';

const state = loadState();
const vaultId = state.vault.contractId;
const buyer = loadKeypair('agent-1');
const balBefore = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(vaultId)]);

const server = createEarnApp(vaultId).listen(0);
const port = server.address().port;
const url = `http://127.0.0.1:${port}/signal`;
try {
  const unpaid = await fetch(url);
  const paymentRequired = unpaid.headers.get('payment-required');
  console.log('unpaid status', unpaid.status, 'PAYMENT-REQUIRED present:', !!paymentRequired);
  let requirements = null;
  try { requirements = JSON.parse(Buffer.from(paymentRequired, 'base64').toString()); } catch {}
  console.log('requirements', JSON.stringify(requirements)?.slice(0, 400));

  const signer = createEd25519Signer(buyer.secret(), 'stellar:testnet');
  const client = new x402Client().register('stellar:*', new ExactStellarScheme(signer));
  const fetchWithPayment = wrapFetchWithPayment(fetch, client);
  const paid = await fetchWithPayment(url);
  const body = await paid.text();
  const settleHeader = paid.headers.get('payment-response') ?? paid.headers.get('x-payment-response');
  let settlement = null;
  try { settlement = JSON.parse(Buffer.from(settleHeader, 'base64').toString()); } catch {}
  console.log('paid status', paid.status, 'body', body.slice(0, 200));
  console.log('settlement', JSON.stringify(settlement)?.slice(0, 400));

  const balAfter = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(vaultId)]);
  const evidence = {
    facilitator: 'https://www.x402.org/facilitator',
    network: 'stellar:testnet', scheme: 'exact', price: '$0.01',
    payToVault: vaultId, buyer: buyer.publicKey(),
    unpaidStatus: unpaid.status, paymentRequiredHeaderPresent: !!paymentRequired,
    requirements, paidStatus: paid.status, settlement,
    vaultUsdcBefore: balBefore.toString(), vaultUsdcAfter: balAfter.toString(),
    at: new Date().toISOString(),
  };
  writeFileSync(new URL('../evidence/x402.json', import.meta.url).pathname, JSON.stringify(evidence, null, 2));
  console.log('vault USDC', balBefore.toString(), '->', balAfter.toString());
} finally {
  server.close();
}
