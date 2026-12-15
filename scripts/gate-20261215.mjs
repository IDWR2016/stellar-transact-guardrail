// Gate 15 Dec 2026: close the four spike gaps, all live on testnet.
//   1. MPP Charge paid through vault.spend (agent = gas only, treasury in
//      vault) + rogue over-cap MPP attempt reverts on ledger.
//   2. Vault -> Soroswap testnet router adapter (rebalance_via_soroswap)
//      with min_out; mini-AMM stays fallback only.
//   3. x402 buyer wallet separate from the agent session key.
//   4. Hash-chained audit log (ALLOW + DENY) anchored on-chain; replay
//      verifier head must equal vault.audit_root.
// Checkpointed in evidence/gate-state.json — safe to re-run after failure.
// Deploys vault v2 (adds rebalance_via_soroswap + owner_withdraw); v1 spike
// vault/evidence remain untouched.
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { Keypair, Operation, Asset } from '@stellar/stellar-sdk';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createEd25519Signer } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import {
  loadKeypair, invoke, read, classicTx, deployWasm, createContract,
  addr, i128, u64, vecAddr, optAddr, bytes32, XLM_SAC, USDC_SAC, USDC_ISSUER, server,
} from './lib.mjs';
import { createMppMerchant, payMppViaVault } from './mpp-vault.mjs';
import { createEarnApp } from './earn-server.mjs';
import { appendAudit, verifyAuditLog } from './audit-log.mjs';

const XLM = 10_000_000n;
const SOROSWAP_ROUTER = 'CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD';
const GATE_PATH = new URL('../evidence/gate-state.json', import.meta.url).pathname;
const state = existsSync(GATE_PATH) ? JSON.parse(readFileSync(GATE_PATH, 'utf8')) : {};
const save = () => writeFileSync(GATE_PATH, JSON.stringify(state, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
const step = async (name, fn) => {
  if (state[name]) { console.log(`skip ${name}`); return state[name]; }
  console.log(`run  ${name} ...`);
  const out = await fn();
  state[name] = out; save();
  console.log(`ok   ${name}: ${JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 400)}`);
  return out;
};

const treasury = loadKeypair('treasury');
const agent = loadKeypair('agent-1');
const payee = loadKeypair('treasury', 1);
console.log('owner', treasury.publicKey(), '\nagent', agent.publicKey(), '\npayee', payee.publicKey());

// --- Vault v2 deploy + init (router = Soroswap from the start) ---
const wasm = await step('vaultV2Wasm', () =>
  deployWasm(treasury, new URL('../target/wasm32v1-none/release/policy_vault.wasm', import.meta.url).pathname));
const vault = await step('vaultV2', () => createContract(treasury, wasm.wasmHash));
const VAULT = vault.contractId;
console.log('VAULT v2', VAULT);
state.accounts = { owner: treasury.publicKey(), agent: agent.publicKey(), payee: payee.publicKey(), soroswapRouter: SOROSWAP_ROUTER };
save();

const expiry = Math.floor(Date.now() / 1000) + 14 * 24 * 3600;
await step('vaultV2Init', () => invoke(treasury, VAULT, 'initialize', [
  addr(treasury.publicKey()), addr(agent.publicKey()), vecAddr([payee.publicKey()]),
  i128(50n * XLM), i128(80n * XLM), addr(XLM_SAC), i128(100n * XLM), u64(expiry),
  optAddr(SOROSWAP_ROUTER),
]));
await step('fundVaultV2Xlm', () => invoke(treasury, XLM_SAC, 'transfer', [
  addr(treasury.publicKey()), addr(VAULT), i128(200n * XLM),
]));
await step('fundVaultV2Usdc', () => invoke(treasury, USDC_SAC, 'transfer', [
  addr(treasury.publicKey()), addr(VAULT), i128(5n * XLM), // 5 USDC (7 dp)
]));

// Agent must hold gas only: sweep its spendable USDC into the vault.
await step('agentUsdcSweep', async () => {
  const bal = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(agent.publicKey())]);
  if (bal === 0n) return { sweptStroops: '0', note: 'already zero' };
  const res = await invoke(agent, USDC_SAC, 'transfer', [addr(agent.publicKey()), addr(VAULT), i128(bal)]);
  const after = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(agent.publicKey())]);
  return { sweptStroops: bal.toString(), agentUsdcAfter: after.toString(), ...res };
});

// --- (2) Soroswap adapter rebalance: 10 XLM -> USDC, min_out = 98% of quote ---
await step('soroswapRebalance', async () => {
  const amountIn = 10n * XLM;
  const quote = await read(agent.publicKey(), SOROSWAP_ROUTER, 'router_get_amounts_out', [
    i128(amountIn), vecAddr([XLM_SAC, USDC_SAC]),
  ]);
  const quotedOut = BigInt(quote[quote.length - 1]);
  const minOut = (quotedOut * 98n) / 100n;
  const pair = await read(agent.publicKey(), SOROSWAP_ROUTER, 'router_pair_for', [addr(XLM_SAC), addr(USDC_SAC)]);
  const usdcBefore = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
  const res = await invoke(agent, VAULT, 'rebalance_via_soroswap', [
    addr(agent.publicKey()), addr(SOROSWAP_ROUTER), addr(XLM_SAC), addr(USDC_SAC),
    i128(amountIn), i128(minOut),
  ]);
  const usdcAfter = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
  const entry = appendAudit('soroswap-rebalance', 'ALLOW', {
    router: SOROSWAP_ROUTER, pair, amountIn: amountIn.toString(),
    quotedOut: quotedOut.toString(), minOut: minOut.toString(),
    received: (usdcAfter - usdcBefore).toString(), tx: res.hash,
  });
  return {
    router: SOROSWAP_ROUTER, pair, amountIn: amountIn.toString(),
    quotedOut: quotedOut.toString(), minOut: minOut.toString(),
    received: (usdcAfter - usdcBefore).toString(), auditSeq: entry.seq, ...res,
  };
});

// --- (1) MPP Charge through vault.spend: ALLOW 0.01 USDC ---
await step('mppVaultAllow', async () => {
  const { httpServer, stats } = createMppMerchant({
    vaultId: VAULT, recipient: payee.publicKey(), currency: USDC_SAC,
    agentPub: agent.publicKey(), priceStroops: 100_000n, // 0.01 USDC
    description: 'Market data tick (vault-gated)',
  });
  await new Promise((r) => httpServer.listen(0, r));
  try {
    const payeeBefore = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(payee.publicKey())]);
    const vaultBefore = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
    const agentBefore = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(agent.publicKey())]);
    const result = await payMppViaVault({
      url: `http://127.0.0.1:${httpServer.address().port}/data`,
      agentKp: agent, vaultId: VAULT, currency: USDC_SAC,
    });
    if (!result.ok) throw new Error(`MPP vault payment failed: ${JSON.stringify(result).slice(0, 300)}`);
    const payeeAfter = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(payee.publicKey())]);
    const vaultAfter = await read(agent.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
    const entry = appendAudit('mpp-spend', 'ALLOW', {
      amountStroops: '100000', recipient: payee.publicKey(), tx: result.txHash,
      challengeId: result.challenge.id,
    });
    return {
      txHash: result.txHash, paidStatus: result.paidStatus, receipt: result.receipt,
      challengeId: result.challenge.id, merchantStats: stats,
      payeeUsdcBefore: payeeBefore.toString(), payeeUsdcAfter: payeeAfter.toString(),
      vaultUsdcBefore: vaultBefore.toString(), vaultUsdcAfter: vaultAfter.toString(),
      agentUsdcBefore: agentBefore.toString(), auditSeq: entry.seq,
    };
  } finally { httpServer.close(); }
});

// --- (1b) Rogue MPP: merchant charges 60 USDC > 50 per-tx cap -> vault reverts ---
await step('mppRogueOverCap', async () => {
  const { httpServer, stats } = createMppMerchant({
    vaultId: VAULT, recipient: payee.publicKey(), currency: USDC_SAC,
    agentPub: agent.publicKey(), priceStroops: 600_000_000n, // 60 USDC > cap
    description: 'Rogue over-cap charge',
  });
  await new Promise((r) => httpServer.listen(0, r));
  try {
    const result = await payMppViaVault({
      url: `http://127.0.0.1:${httpServer.address().port}/data`,
      agentKp: agent, vaultId: VAULT, currency: USDC_SAC,
    });
    if (result.ok) throw new Error('rogue over-cap MPP unexpectedly succeeded');
    const entry = appendAudit('mpp-spend', 'DENY', {
      amountStroops: '600000000', recipient: payee.publicKey(),
      reason: 'per-tx cap exceeded (vault Error #7)', rogueTx: result.rogue.hash,
      challengeId: result.challenge.id,
    });
    return {
      rogueTx: result.rogue.hash, rogueStatus: result.rogue.status,
      simError: result.simError, merchantStats: stats, auditSeq: entry.seq,
    };
  } finally { httpServer.close(); }
});

// --- (3) x402 buyer wallet, separate from agent ---
function loadOrCreateBuyer() {
  const path = `${homedir()}/.config/stellar/identity/buyer-x402.secret.json`;
  if (existsSync(path)) return Keypair.fromSecret(JSON.parse(readFileSync(path, 'utf8')).secret);
  const kp = Keypair.random();
  writeFileSync(path, JSON.stringify({ secret: kp.secret(), publicKey: kp.publicKey(), note: 'testnet throwaway x402 buyer, created 2026-12-15' }));
  chmodSync(path, 0o600);
  return kp;
}
const buyer = loadOrCreateBuyer();
console.log('buyer', buyer.publicKey(), '(agent', agent.publicKey() + ')');
if (buyer.publicKey() === agent.publicKey()) throw new Error('buyer must differ from agent');

await step('buyerSetup', async () => {
  let exists = true;
  try { await server.getAccount(buyer.publicKey()); } catch { exists = false; }
  let friendbot = null;
  if (!exists) {
    const r = await fetch(`https://friendbot.stellar.org?addr=${buyer.publicKey()}`);
    friendbot = r.status;
    if (!r.ok) throw new Error(`friendbot ${r.status}`);
  }
  const trust = await classicTx(buyer, (b) => b.addOperation(Operation.changeTrust({
    asset: new Asset('USDC', USDC_ISSUER),
  })));
  const buy = await classicTx(buyer, (b) => b.addOperation(Operation.pathPaymentStrictReceive({
    sendAsset: Asset.native(), sendMax: '10', destination: buyer.publicKey(),
    destAsset: new Asset('USDC', USDC_ISSUER), destAmount: '1', path: [],
  })));
  const bal = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(buyer.publicKey())]);
  return { buyer: buyer.publicKey(), friendbot, trustTx: trust.hash, buyUsdcTx: buy.hash, buyerUsdcStroops: bal.toString() };
});

await step('x402EarnSeparateBuyer', async () => {
  const vaultBefore = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
  const buyerBefore = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(buyer.publicKey())]);
  const httpServer = createEarnApp(VAULT).listen(0);
  const url = `http://127.0.0.1:${httpServer.address().port}/signal`;
  try {
    const unpaid = await fetch(url);
    const signer = createEd25519Signer(buyer.secret(), 'stellar:testnet');
    const client = new x402Client().register('stellar:*', new ExactStellarScheme(signer));
    const paid = await wrapFetchWithPayment(fetch, client)(url);
    const body = await paid.text();
    const settleHeader = paid.headers.get('payment-response') ?? paid.headers.get('x-payment-response');
    let settlement = null;
    try { settlement = JSON.parse(Buffer.from(settleHeader, 'base64').toString()); } catch { /* keep null */ }
    if (paid.status !== 200) throw new Error(`x402 paid status ${paid.status}: ${body.slice(0, 200)}`);
    const vaultAfter = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
    const buyerAfter = await read(buyer.publicKey(), USDC_SAC, 'balance', [addr(buyer.publicKey())]);
    const entry = appendAudit('x402-earn', 'ALLOW', {
      amountStroops: '100000', buyer: buyer.publicKey(), tx: settlement?.transaction ?? null,
    });
    return {
      buyer: buyer.publicKey(), agent: agent.publicKey(), buyerIsAgent: false,
      unpaidStatus: unpaid.status, paidStatus: paid.status, settlement,
      vaultUsdcBefore: vaultBefore.toString(), vaultUsdcAfter: vaultAfter.toString(),
      buyerUsdcBefore: buyerBefore.toString(), buyerUsdcAfter: buyerAfter.toString(),
      auditSeq: entry.seq,
    };
  } finally { httpServer.close(); }
});

// --- (4) Anchor audit root + replay verification against on-chain root ---
await step('auditAnchor', async () => {
  const before = verifyAuditLog();
  if (!before.ok) throw new Error(`audit chain broken: ${before.errors.join('; ')}`);
  const res = await invoke(agent, VAULT, 'anchor_audit_root', [addr(agent.publicKey()), bytes32(before.root)]);
  const onChain = await read(agent.publicKey(), VAULT, 'audit_root');
  const onChainHex = Buffer.from(onChain).toString('hex');
  const replay = verifyAuditLog();
  return {
    entries: before.count, root: before.root, onChainRoot: onChainHex,
    replayMatchesOnChain: replay.ok && replay.root === onChainHex, ...res,
  };
});

// Final snapshot
const cfg = await read(treasury.publicKey(), VAULT, 'get_config');
state.snapshot = {
  config: JSON.parse(JSON.stringify(cfg, (_, v) => (typeof v === 'bigint' ? v.toString() : v))),
  spentInWindow: (await read(treasury.publicKey(), VAULT, 'spent_in_window')).toString(),
  vaultXlmStroops: (await read(treasury.publicKey(), XLM_SAC, 'balance', [addr(VAULT)])).toString(),
  vaultUsdcStroops: (await read(treasury.publicKey(), USDC_SAC, 'balance', [addr(VAULT)])).toString(),
  agentUsdcStroops: (await read(treasury.publicKey(), USDC_SAC, 'balance', [addr(agent.publicKey())])).toString(),
  at: new Date().toISOString(),
};
save();
console.log('snapshot', JSON.stringify(state.snapshot, null, 2));
console.log('GATE DONE');
