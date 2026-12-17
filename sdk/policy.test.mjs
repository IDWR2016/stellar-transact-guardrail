import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDrift, evaluateX402Fee, evaluateProposal } from './policy.mjs';
import { ruleBasedProposal, propose } from './proposer.mjs';

test('drift: inside band holds', () => {
  const d = evaluateDrift({ xlm: 100, usdc: 12, xlmPriceUsd: 0.12 }); // 50% USDC
  assert.equal(d.action, 'hold'); assert.equal(d.inBand, true);
});

test('drift: USDC-light buys back to target', () => {
  const d = evaluateDrift({ xlm: 185, usdc: 2.67, xlmPriceUsd: 0.12 }); // ~10.7% USDC
  assert.equal(d.action, 'buy_usdc');
  assert.ok(Math.abs(d.amountUsd - (0.5 * (185 * 0.12 + 2.67) - 2.67)) < 1e-9);
});

test('drift: USDC-heavy sells', () => {
  const d = evaluateDrift({ xlm: 10, usdc: 90, xlmPriceUsd: 0.12 });
  assert.equal(d.action, 'sell_usdc');
});

test('drift: dust rebalance held, empty vault held, bad input throws', () => {
  assert.equal(evaluateDrift({ xlm: 1, usdc: 0.01, xlmPriceUsd: 0.12 }).action, 'hold');
  assert.equal(evaluateDrift({ xlm: 0, usdc: 0, xlmPriceUsd: 0.12 }).action, 'hold');
  assert.throws(() => evaluateDrift({ xlm: -1, usdc: 0, xlmPriceUsd: 0.12 }), TypeError);
});

test('x402 fee cap: absolute and bps ceilings', () => {
  assert.equal(evaluateX402Fee({ feeUsd: 0.01, expectedRevenueUsd: 1 }).allow, true);
  assert.equal(evaluateX402Fee({ feeUsd: 0.06, expectedRevenueUsd: 100 }).allow, false); // abs cap
  assert.equal(evaluateX402Fee({ feeUsd: 0.04, expectedRevenueUsd: 0.1 }).allow, false); // 10% bps cap = $0.01
  assert.equal(evaluateX402Fee({ feeUsd: 0.01 }).allow, true); // no revenue estimate -> abs cap only
});

test('evaluateProposal gates rebalance direction and unknown kinds', () => {
  const balances = { xlm: 185, usdc: 2.67, xlmPriceUsd: 0.12 };
  assert.equal(evaluateProposal({ kind: 'rebalance', direction: 'buy_usdc', balances }).allow, true);
  assert.equal(evaluateProposal({ kind: 'rebalance', direction: 'sell_usdc', balances }).allow, false);
  assert.equal(evaluateProposal({ kind: 'drain_everything' }).allow, false);
});

test('rule-based proposer mirrors policy; LLM path falls back without key', async () => {
  const ctx = { balances: { xlm: 185, usdc: 2.67, xlmPriceUsd: 0.12 } };
  assert.equal(ruleBasedProposal(ctx).kind, 'rebalance');
  const p = await propose(ctx, { apiKey: '' });
  assert.equal(p.source, 'rules-fallback');
  assert.equal(evaluateProposal(p).allow, true);
});

test('proposer parses GLM JSON and falls back on HTTP 429', async () => {
  const ctx = { balances: { xlm: 100, usdc: 12, xlmPriceUsd: 0.12 } };
  const okFetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"kind":"hold","rationale":"in band"}' } }] }) });
  const p = await propose(ctx, { apiKey: 'test', fetchImpl: okFetch });
  assert.equal(p.kind, 'hold'); assert.equal(p.source, 'glm-4.7-flash');
  const limited = async () => ({ ok: false, status: 429, json: async () => ({}) });
  const q = await propose(ctx, { apiKey: 'test', fetchImpl: limited });
  assert.equal(q.source, 'rules-fallback'); assert.match(q.fallbackReason, /429/);
});
