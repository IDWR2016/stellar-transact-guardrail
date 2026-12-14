// Spike 14 Des 2026: deploy Policy Vault + Mini AMM to testnet and produce
// on-chain evidence: ALLOW spend, ROGUE reverts (over-cap + non-allowlist),
// kill-switch pause revert, audit-root anchor, atomic rebalance with min_out.
// Checkpointed in evidence/state.json — safe to re-run after a failure.
import { createHash } from 'node:crypto';
import { Operation, Asset } from '@stellar/stellar-sdk';
import {
  loadKeypair, loadState, saveState, invoke, invokeExpectRevert, read,
  classicTx, deployWasm, createContract, addr, i128, u64, bool, vecAddr,
  optAddr, bytes32, XLM_SAC, USDC_SAC, server,
} from './lib.mjs';

const XLM = 10_000_000n; // stroops per XLM (7 decimals)
const state = loadState();
const step = async (name, fn) => {
  if (state[name]) { console.log(`skip ${name}`); return state[name]; }
  console.log(`run  ${name} ...`);
  const out = await fn();
  state[name] = out;
  saveState(state);
  console.log(`ok   ${name}: ${JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v)).slice(0, 300)}`);
  return out;
};

const treasury = loadKeypair('treasury');       // owner
const agent = loadKeypair('agent-1');          // agent session key
const payee = loadKeypair('treasury', 1);      // allowlisted payee (derived, recoverable)
console.log('owner   ', treasury.publicKey());
console.log('agent   ', agent.publicKey());
console.log('payee   ', payee.publicKey());
console.log('XLM SAC ', XLM_SAC);
console.log('USDC SAC', USDC_SAC);
state.accounts = { owner: treasury.publicKey(), agent: agent.publicKey(), payee: payee.publicKey(), xlmSac: XLM_SAC, usdcSac: USDC_SAC };
saveState(state);

// Soroswap testnet router liveness (docs address, verified via RPC ledger entry)
await step('soroswapRouterCheck', async () => {
  const router = 'CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD';
  try {
    const { xdr, Address } = await import('@stellar/stellar-sdk');
    const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(router).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }));
    const res = await server.getLedgerEntries(key);
    return { router, live: res.entries.length > 0, latestLedger: res.latestLedger };
  } catch (e) {
    return { router, live: false, error: String(e.message ?? e) };
  }
});

const vaultWasm = await step('vaultWasm', () =>
  deployWasm(treasury, new URL('../target/wasm32v1-none/release/policy_vault.wasm', import.meta.url).pathname));
const vault = await step('vault', () => createContract(treasury, vaultWasm.wasmHash));
const VAULT = vault.contractId;
console.log('VAULT', VAULT);

await step('payeeAccount', async () => {
  try { await server.getAccount(payee.publicKey()); return { exists: true }; }
  catch { return classicTx(treasury, (b) => b.addOperation(Operation.createAccount({ destination: payee.publicKey(), startingBalance: '2' }))); }
});

const expiry = Math.floor(Date.now() / 1000) + 14 * 24 * 3600;
await step('vaultInit', () => invoke(treasury, VAULT, 'initialize', [
  addr(treasury.publicKey()), addr(agent.publicKey()), vecAddr([payee.publicKey()]),
  i128(50n * XLM),        // per-tx cap 50 XLM
  i128(80n * XLM),        // rolling 24h cap 80 XLM
  addr(XLM_SAC),          // reserve token
  i128(100n * XLM),       // min reserve floor 100 XLM
  u64(expiry),
  optAddr(null),
]));

await step('fundVault', () => invoke(treasury, XLM_SAC, 'transfer', [
  addr(treasury.publicKey()), addr(VAULT), i128(200n * XLM),
]));

// (a) ALLOW: agent spends 5 XLM to allowlisted payee
await step('spendAllow', () => invoke(agent, VAULT, 'spend', [
  addr(agent.publicKey()), addr(XLM_SAC), addr(payee.publicKey()), i128(5n * XLM),
]));

// (b) ROGUE 1: over per-tx cap, direct to vault, off-chain policy "off"
const probeSpend = { method: 'spend', args: [addr(agent.publicKey()), addr(XLM_SAC), addr(payee.publicKey()), i128(1n * XLM)] };
await step('rogueOverCap', () => invokeExpectRevert(agent, VAULT, 'spend', [
  addr(agent.publicKey()), addr(XLM_SAC), addr(payee.publicKey()), i128(100n * XLM),
], probeSpend));
// (b) ROGUE 2: non-allowlisted payee (treasury itself is not allowlisted)
await step('rogueNonAllowlist', () => invokeExpectRevert(agent, VAULT, 'spend', [
  addr(agent.publicKey()), addr(XLM_SAC), addr(treasury.publicKey()), i128(1n * XLM),
], probeSpend));

// (c) Kill-switch: owner pauses, agent spend reverts, owner unpauses
await step('pause', () => invoke(treasury, VAULT, 'set_paused', [addr(treasury.publicKey()), bool(true)]));
await step('spendWhilePaused', () => invokeExpectRevert(agent, VAULT, 'spend', [
  addr(agent.publicKey()), addr(XLM_SAC), addr(payee.publicKey()), i128(1n * XLM),
], { method: 'get_config', args: [] }));
await step('unpause', () => invoke(treasury, VAULT, 'set_paused', [addr(treasury.publicKey()), bool(false)]));

// Audit-root anchor (hash of a sample decision-log head)
const auditRoot = createHash('sha256').update('policy-vault-spike-20261214:allow+rogue+pause').digest('hex');
await step('anchorAuditRoot', async () => ({
  root: auditRoot,
  ...(await invoke(agent, VAULT, 'anchor_audit_root', [addr(agent.publicKey()), bytes32(auditRoot)])),
}));

// Router gate: deploy mini-AMM fallback, seed 20 XLM / 8 USDC, approve as router
const ammWasm = await step('ammWasm', () =>
  deployWasm(treasury, new URL('../target/wasm32v1-none/release/mini_amm.wasm', import.meta.url).pathname));
const amm = await step('amm', () => createContract(treasury, ammWasm.wasmHash));
const AMM = amm.contractId;
console.log('AMM', AMM);
await step('ammInit', () => invoke(treasury, AMM, 'initialize', [
  addr(treasury.publicKey()), addr(XLM_SAC), addr(USDC_SAC),
]));
// Top up treasury USDC via SDEX path payment (testnet order book) for seeding
await step('buyUsdc', () => classicTx(treasury, (b) => b.addOperation(Operation.pathPaymentStrictReceive({
  sendAsset: Asset.native(), sendMax: '30', destination: treasury.publicKey(),
  destAsset: new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'),
  destAmount: '20', path: [],
}))));
await step('ammSeed', () => invoke(treasury, AMM, 'seed', [
  addr(treasury.publicKey()), i128(20n * XLM), i128(8n * XLM), // 8 USDC (7 dp)
]));
await step('setRouter', () => invoke(treasury, VAULT, 'set_router', [addr(treasury.publicKey()), optAddr(AMM)]));

// Atomic rebalance: 10 XLM -> USDC, min_out 2.5 USDC (pool 20/8 quotes ~2.66),
// verified by balance delta in-contract
await step('rebalance', () => invoke(agent, VAULT, 'rebalance', [
  addr(agent.publicKey()), addr(AMM), addr(XLM_SAC), addr(USDC_SAC),
  i128(10n * XLM), i128(25n * XLM / 10n),
]));

// Final state snapshot
const cfg = await read(treasury.publicKey(), VAULT, 'get_config');
const spent = await read(treasury.publicKey(), VAULT, 'spent_in_window');
const vaultXlm = await read(treasury.publicKey(), XLM_SAC, 'balance', [addr(VAULT)]);
const vaultUsdc = await read(treasury.publicKey(), USDC_SAC, 'balance', [addr(VAULT)]);
const reserves = await read(treasury.publicKey(), AMM, 'get_reserves');
state.snapshot = {
  config: JSON.parse(JSON.stringify(cfg, (_, v) => (typeof v === 'bigint' ? v.toString() : v))),
  spentInWindow: spent.toString(),
  vaultXlmStroops: vaultXlm.toString(),
  vaultUsdcStroops: vaultUsdc.toString(),
  ammReserves: reserves.map((r) => r.toString()),
  at: new Date().toISOString(),
};
saveState(state);
console.log('snapshot', JSON.stringify(state.snapshot, null, 2));
console.log('SPIKE DONE');
