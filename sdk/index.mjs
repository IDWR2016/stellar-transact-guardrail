// stellar-transact-guardrail SDK (thin): policy gates + LLM proposer.
// The vault contract is the enforcer; this package is the agent-side layer.
//
//   import { evaluateProposal, propose } from './sdk/index.mjs';
//   const proposal = await propose({ balances: { xlm, usdc, xlmPriceUsd } });
//   const decision = evaluateProposal(proposal); // gate before any tx
export { DEFAULT_POLICY, evaluateDrift, evaluateX402Fee, evaluateProposal } from './policy.mjs';
export { propose, ruleBasedProposal, PROPOSER_MODEL } from './proposer.mjs';
