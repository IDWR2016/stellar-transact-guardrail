// Off-chain policy layer (defense in depth — the Soroban vault remains the
// hard enforcer; even if this layer is bypassed or prompt-injected, rogue
// calls revert on-chain). Pure functions, no keys, no network.
//
// Two rules the vault cannot express by itself:
//  1. Drift band: keep the vault's USDC share of total value inside
//     [target - band, target + band]; propose a rebalance only outside it,
//     sized to return to target (not to the band edge, avoiding churn).
//  2. x402 fee cap: an agent may only pay an x402/MPP charge when the fee
//     is <= min(absolute cap, maxFeeBps of the expected revenue it unlocks).

export const DEFAULT_POLICY = Object.freeze({
  targetUsdcShare: 0.5,      // 50% of vault value in USDC
  driftBand: 0.1,            // ±10 percentage points before rebalancing
  minRebalanceUsd: 1,        // ignore dust rebalances
  x402: Object.freeze({
    maxFeeUsd: 0.05,         // absolute ceiling per charge
    maxFeeBps: 1000,         // and at most 10% of expected revenue
  }),
});

/**
 * Evaluate portfolio drift.
 * @param {{xlm:number, usdc:number, xlmPriceUsd:number}} balances human units
 * @returns {{totalUsd:number, usdcShare:number, inBand:boolean,
 *            action:'hold'|'buy_usdc'|'sell_usdc', amountUsd:number, reason:string}}
 */
export function evaluateDrift(balances, policy = DEFAULT_POLICY) {
  const { xlm, usdc, xlmPriceUsd } = balances;
  for (const [k, v] of Object.entries({ xlm, usdc, xlmPriceUsd })) {
    if (!Number.isFinite(v) || v < 0) throw new TypeError(`${k} must be a finite number >= 0`);
  }
  if (xlmPriceUsd === 0) throw new TypeError('xlmPriceUsd must be > 0');
  const xlmUsd = xlm * xlmPriceUsd;
  const totalUsd = xlmUsd + usdc;
  if (totalUsd === 0) {
    return { totalUsd: 0, usdcShare: 0, inBand: true, action: 'hold', amountUsd: 0, reason: 'empty vault' };
  }
  const usdcShare = usdc / totalUsd;
  const lo = policy.targetUsdcShare - policy.driftBand;
  const hi = policy.targetUsdcShare + policy.driftBand;
  if (usdcShare >= lo && usdcShare <= hi) {
    return { totalUsd, usdcShare, inBand: true, action: 'hold', amountUsd: 0,
      reason: `USDC share ${(usdcShare * 100).toFixed(1)}% inside band ${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}%` };
  }
  const deltaUsd = policy.targetUsdcShare * totalUsd - usdc; // + buy USDC, - sell
  const amountUsd = Math.abs(deltaUsd);
  if (amountUsd < policy.minRebalanceUsd) {
    return { totalUsd, usdcShare, inBand: false, action: 'hold', amountUsd: 0,
      reason: `drift ${(usdcShare * 100).toFixed(1)}% but rebalance $${amountUsd.toFixed(2)} below dust floor $${policy.minRebalanceUsd}` };
  }
  return { totalUsd, usdcShare, inBand: false,
    action: deltaUsd > 0 ? 'buy_usdc' : 'sell_usdc', amountUsd,
    reason: `USDC share ${(usdcShare * 100).toFixed(1)}% outside band ${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}%; rebalance $${amountUsd.toFixed(2)} back to ${(policy.targetUsdcShare * 100).toFixed(0)}% target` };
}

/**
 * Gate an x402/MPP charge before the agent pays it.
 * @param {{feeUsd:number, expectedRevenueUsd?:number}} charge
 * @returns {{allow:boolean, capUsd:number, reason:string}}
 */
export function evaluateX402Fee(charge, policy = DEFAULT_POLICY) {
  const { feeUsd, expectedRevenueUsd = Infinity } = charge;
  if (!Number.isFinite(feeUsd) || feeUsd < 0) throw new TypeError('feeUsd must be a finite number >= 0');
  const bpsCap = Number.isFinite(expectedRevenueUsd)
    ? (expectedRevenueUsd * policy.x402.maxFeeBps) / 10000
    : Infinity;
  const capUsd = Math.min(policy.x402.maxFeeUsd, bpsCap);
  const allow = feeUsd <= capUsd;
  return { allow, capUsd,
    reason: allow
      ? `fee $${feeUsd} within cap $${capUsd.toFixed(4)}`
      : `fee $${feeUsd} exceeds cap $${capUsd.toFixed(4)} (abs $${policy.x402.maxFeeUsd}, ${policy.x402.maxFeeBps}bps of revenue)` };
}

/** Combine both gates into one decision record for the audit log. */
export function evaluateProposal(proposal, policy = DEFAULT_POLICY) {
  const checks = [];
  if (proposal.kind === 'rebalance') {
    const d = evaluateDrift(proposal.balances, policy);
    checks.push({ rule: 'drift-band', allow: d.action !== 'hold' && d.action === proposal.direction, detail: d });
  } else if (proposal.kind === 'x402_charge' || proposal.kind === 'mpp_charge') {
    const f = evaluateX402Fee(proposal, policy);
    checks.push({ rule: 'x402-fee-cap', allow: f.allow, detail: f });
  } else {
    checks.push({ rule: 'known-kind', allow: false, detail: { reason: `unknown proposal kind: ${proposal.kind}` } });
  }
  return { allow: checks.every((c) => c.allow), checks };
}
