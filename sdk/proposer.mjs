// LLM proposer: the model only *proposes*; sdk/policy.mjs gates every
// proposal and the Soroban vault enforces hard invariants on-chain.
// A prompt-injected proposer therefore cannot move funds outside policy.
//
// Provider: Z.ai (GLM-4.7-Flash) via ZAI_API_KEY env. Without a key (or on
// any provider error / 429) it falls back to a deterministic rule-based
// proposer, so the cycle never depends on LLM availability.
import { evaluateDrift, evaluateX402Fee, DEFAULT_POLICY } from './policy.mjs';

const ZAI_URL = 'https://api.z.ai/api/paas/v4/chat/completions';
export const PROPOSER_MODEL = 'glm-4.7-flash';

/** Deterministic fallback: same inputs -> same proposal, no network. */
export function ruleBasedProposal(context, policy = DEFAULT_POLICY) {
  if (context.pendingCharge) {
    const gate = evaluateX402Fee(context.pendingCharge, policy);
    return { kind: context.pendingCharge.kind ?? 'x402_charge', ...context.pendingCharge,
      source: 'rules', rationale: gate.reason };
  }
  const drift = evaluateDrift(context.balances, policy);
  if (drift.action === 'hold') {
    return { kind: 'hold', source: 'rules', rationale: drift.reason };
  }
  return { kind: 'rebalance', direction: drift.action, amountUsd: drift.amountUsd,
    balances: context.balances, source: 'rules', rationale: drift.reason };
}

function parseProposal(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('no JSON object in model output');
  const p = JSON.parse(m[0]);
  if (!['rebalance', 'x402_charge', 'mpp_charge', 'hold'].includes(p.kind)) {
    throw new Error(`invalid proposal kind: ${p.kind}`);
  }
  return p;
}

/**
 * Ask GLM-4.7-Flash for one proposal; validate shape; never execute here.
 * @returns proposal object with source 'glm-4.7-flash' or 'rules-fallback'
 */
export async function propose(context, { policy = DEFAULT_POLICY, fetchImpl = fetch, apiKey = process.env.ZAI_API_KEY } = {}) {
  if (!apiKey) return { ...ruleBasedProposal(context, policy), source: 'rules-fallback', fallbackReason: 'ZAI_API_KEY not set' };
  const prompt = [
    'You are the proposer for a Stellar policy vault. Reply with ONE JSON object only.',
    'Allowed kinds: {"kind":"rebalance","direction":"buy_usdc"|"sell_usdc","amountUsd":n,"rationale":"..."}',
    '{"kind":"x402_charge","feeUsd":n,"expectedRevenueUsd":n,"rationale":"..."} or {"kind":"hold","rationale":"..."}.',
    `Policy: target USDC share ${policy.targetUsdcShare}, drift band ±${policy.driftBand}, x402 fee cap $${policy.x402.maxFeeUsd} and ${policy.x402.maxFeeBps}bps of revenue.`,
    `Context: ${JSON.stringify(context)}`,
  ].join('\n');
  try {
    const res = await fetchImpl(ZAI_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: PROPOSER_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.2 }),
    });
    if (!res.ok) throw new Error(`Z.ai HTTP ${res.status}`);
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content ?? '';
    const p = parseProposal(text);
    if (p.kind === 'rebalance') p.balances = context.balances;
    return { ...p, source: PROPOSER_MODEL };
  } catch (err) {
    return { ...ruleBasedProposal(context, policy), source: 'rules-fallback', fallbackReason: String(err.message ?? err) };
  }
}
