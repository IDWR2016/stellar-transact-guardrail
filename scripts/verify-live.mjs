// npm run verify:live — re-check every spike claim against testnet RPC.
// Prints PASS/FAIL per claim with Stellar Expert links. No keys needed.
import { readFileSync, existsSync } from 'node:fs';
import { loadState, read, addr, server, XLM_SAC, USDC_SAC, expertTx, expertContract } from './lib.mjs';
import { verifyAuditLog } from './audit-log.mjs';

const state = loadState();
const readJson = (p) => (existsSync(new URL(p, import.meta.url).pathname)
  ? JSON.parse(readFileSync(new URL(p, import.meta.url).pathname, 'utf8')) : null);
const x402 = readJson('../evidence/x402.json');
const mpp = readJson('../evidence/mpp.json');
const VAULT = state.vault.contractId;
const AMM = state.amm.contractId;
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

console.log(`Policy Vault  ${VAULT}\n              ${expertContract(VAULT)}`);
console.log(`Mini AMM      ${AMM}\n              ${expertContract(AMM)}`);
console.log(`Soroswap testnet router ${state.soroswapRouterCheck.router} live=${state.soroswapRouterCheck.live}\n`);

const txChecks = [
  ['vault deploy', state.vault.hash, 'SUCCESS'],
  ['vault initialize', state.vaultInit.hash, 'SUCCESS'],
  ['fund vault 200 XLM', state.fundVault.hash, 'SUCCESS'],
  ['ALLOW spend 5 XLM', state.spendAllow.hash, 'SUCCESS'],
  ['ROGUE over-cap reverts (#7 CapExceeded)', state.rogueOverCap.hash, 'FAILED'],
  ['ROGUE non-allowlist reverts (#6 NotAllowlisted)', state.rogueNonAllowlist.hash, 'FAILED'],
  ['kill-switch pause', state.pause.hash, 'SUCCESS'],
  ['spend while paused reverts (#4 Paused)', state.spendWhilePaused.hash, 'FAILED'],
  ['unpause', state.unpause.hash, 'SUCCESS'],
  ['anchor audit root', state.anchorAuditRoot.hash, 'SUCCESS'],
  ['AMM seed 20 XLM / 8 USDC', state.ammSeed.hash, 'SUCCESS'],
  ['atomic rebalance 10 XLM -> USDC (min_out enforced)', state.rebalance.hash, 'SUCCESS'],
];
for (const [name, hash, expected] of txChecks) {
  const res = await server.getTransaction(hash);
  check(name, res.status === expected, `${res.status} ${expertTx(hash)}`);
}
if (x402?.settlement?.transaction) {
  const res = await server.getTransaction(x402.settlement.transaction);
  check('x402 earn settlement into vault', res.status === 'SUCCESS', expertTx(x402.settlement.transaction));
}
if (mpp?.receipt) {
  const receipt = JSON.parse(Buffer.from(mpp.receipt, 'base64').toString());
  const res = await server.getTransaction(receipt.reference);
  check('MPP charge settlement', res.status === 'SUCCESS', expertTx(receipt.reference));
}

const src = state.accounts.owner;
const cfg = await read(src, VAULT, 'get_config');
const spent = await read(src, VAULT, 'spent_in_window');
const vaultXlm = await read(src, XLM_SAC, 'balance', [addr(VAULT)]);
const vaultUsdc = await read(src, USDC_SAC, 'balance', [addr(VAULT)]);
const root = await read(src, VAULT, 'audit_root');
check('vault not paused', cfg.paused === false);
check('router is mini-AMM', cfg.router === AMM, cfg.router);
check('audit root matches anchored hash', Buffer.from(root).toString('hex') === state.anchorAuditRoot.root);
// --- Gate 15 Dec: vault v2, Soroswap adapter, vault-gated MPP, separate
// x402 buyer, hash-chained audit log anchored on-chain ---
const gate = readJson('../evidence/gate-state.json');
if (gate?.vaultV2) {
  const VAULT2 = gate.vaultV2.contractId;
  console.log(`\nPolicy Vault v2 ${VAULT2}\n                ${expertContract(VAULT2)}`);
  const gateTx = [
    ['v2 agent USDC sweep (agent = gas only)', gate.agentUsdcSweep.hash, 'SUCCESS'],
    ['v2 Soroswap rebalance 10 XLM -> USDC (min_out)', gate.soroswapRebalance.hash, 'SUCCESS'],
    ['v2 MPP charge paid through vault.spend', gate.mppVaultAllow.txHash, 'SUCCESS'],
    ['v2 rogue MPP over-cap reverts (#7 CapExceeded)', gate.mppRogueOverCap.rogueTx, 'FAILED'],
    ['v2 x402 earn, buyer separate from agent', gate.x402EarnSeparateBuyer.settlement.transaction, 'SUCCESS'],
    ['v2 audit root anchor', gate.auditAnchor.hash, 'SUCCESS'],
  ];
  for (const [name, hash, expected] of gateTx) {
    const res = await server.getTransaction(hash);
    check(name, res.status === expected, `${res.status} ${expertTx(hash)}`);
  }
  const cfg2 = await read(src, VAULT2, 'get_config');
  check('v2 router is Soroswap testnet router', cfg2.router === gate.accounts.soroswapRouter, cfg2.router);
  check('x402 buyer != agent', gate.x402EarnSeparateBuyer.buyer !== gate.x402EarnSeparateBuyer.agent,
    gate.x402EarnSeparateBuyer.buyer);
  const agentUsdc = await read(src, USDC_SAC, 'balance', [addr(gate.accounts.agent)]);
  check('agent holds 0 USDC (gas only)', agentUsdc === 0n, `${agentUsdc} stroops`);
  const replay = verifyAuditLog();
  const onChainRoot = Buffer.from(await read(src, VAULT2, 'audit_root')).toString('hex');
  check('audit log replay root == on-chain root', replay.ok && replay.root === onChainRoot,
    `${replay.count} entries, root ${replay.root.slice(0, 16)}…`);
}

console.log(`\nspent in rolling window: ${Number(spent) / 1e7} XLM (cap ${Number(cfg.rolling_cap) / 1e7})`);
console.log(`vault balance: ${Number(vaultXlm) / 1e7} XLM + ${Number(vaultUsdc) / 1e7} USDC (floor ${Number(cfg.min_reserve_floor) / 1e7} XLM)`);
console.log(failures === 0 ? '\nALL CHECKS PASS' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
