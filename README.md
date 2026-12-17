# Outcome-Gated Self-Funding Agent Vault

**The reference policy layer for the x402 Earn → Soroban Enforcer → MPP Spend cycle.**

Stellar's x402 docs bound an agent only by its account balance or a token
allowance. This project puts a **Soroban Thin Policy Vault** between earning
and spending: x402 revenue lands *inside* the vault, and the agent session
key can only move funds inside hard on-chain invariants — payee allowlist,
per-transaction cap, rolling-24h cap, minimum reserve floor (drawdown stop),
owner kill-switch, session expiry, and an audit-root anchor for the
hash-chained decision log. Even with every off-chain guardrail switched off
or prompt-injected, a rogue agent calling the vault directly reverts
on-chain. We prove that with real failed transactions, not simulations.

Built for **Stellar Hacks: Full Orbit** (DoraHacks). Testnet only.

## Architecture

```
buyer ──x402 exact ($0.01 USDC)──▶ ┌──────────────────────────────┐
                                   │  Soroban Policy Vault        │
data service ◀──MPP charge──────── │  allowlist · caps · floor    │
                                   │  kill-switch · expiry        │
agent session key ──spend/rebalance▶  audit-root anchor           │
owner (treasury) ──pause/router──▶ └──────┬───────────────────────┘
                                          │ rebalance (atomic, min_out
                                          │ re-verified by balance delta)
                                   approved Soroban DEX router
                                   (mini-AMM fallback / Soroswap)
```

## Contracts

| Contract | Purpose |
|---|---|
| `contracts/policy-vault` | Thin policy enforcer (~250 LOC Rust): `spend`, `rebalance`, `set_paused`, `set_router`, `set_allowlist`, `anchor_audit_root` |
| `contracts/mini-amm` | Constant-product AMM fallback venue (~110 LOC) with the router interface the vault expects; `set_router` can point at Soroswap later |

Vault error codes: `3 Unauthorized · 4 Paused · 5 Expired · 6 NotAllowlisted ·
7 CapExceeded · 8 RollingCapExceeded · 9 FloorBreached · 11 RouterNotApproved ·
12 MinOutNotMet`.

## Verify it live (30 seconds, no keys)

```bash
npm install
npm run verify:live
```

Re-checks every claim below against testnet RPC and prints PASS/FAIL with
Stellar Expert links. Full evidence table: [EVIDENCE-SPIKE.md](EVIDENCE-SPIKE.md).

## Run the spike yourself

```bash
export PATH=$HOME/.cargo/bin:$PATH
cargo test                                   # 13 unit tests, negative per invariant
stellar contract build                       # wasm32v1-none
node scripts/spike.mjs                       # deploy + ALLOW/ROGUE/pause/rebalance evidence
node scripts/x402-handshake.mjs              # x402 earn: 402 -> paid -> settle into vault
node mpp-spike/handshake.mjs                 # MPP charge: WWW-Authenticate -> paid -> receipt
npm run verify:live
```

Keys are read from `~/.config/stellar/identity/*.toml` (stellar-cli format),
derived SLIP-0010 `m/44'/148'/0'` in memory, verified against expected
public keys, never printed or committed. `mpp-spike/` is an isolated package
because `@stellar/mpp@0.7.1` peer-requires `@stellar/stellar-sdk ^15.1.0`
while the main spike uses SDK 17.5.0.

## Status (15 Dec 2026 gate)

LIVE on testnet, full cycle closed: x402 earn from a buyer wallet separate
from the agent settles into vault v2
(`CBFRCPOWSJAMEABYA6HCUQXQHL7E6A2ZUFYPOYQCV5ZMJZUWT7YI2XZC`); the agent
holds gas only (0 USDC — swept into the vault); MPP charge is paid through
`vault.spend` with a vault-aware merchant verifier (the stock
`@stellar/mpp` verifier only accepts EOA `transfer` payers — see
EVIDENCE-GATE-20261215.md), and a rogue over-cap MPP charge reverts
on-chain as a FAILED tx; rebalance runs through the real Soroswap testnet
router with `min_out` re-verified by balance delta (mini-AMM is fallback
only); every ALLOW/DENY decision is in a hash-chained audit log whose
replayed head matches the on-chain anchored root. Earlier spike evidence:
EVIDENCE-SPIKE.md. Run `npm run verify:live` to re-check all of it.

## Console, off-chain policy, LLM proposer, SDK (17 Dec 2026)

```bash
npm run console        # http://localhost:8787 — one screen, live RPC
npm run test:sdk       # 8 policy/proposer unit tests
```

- **Console** (`console/`): vault v2 balance, rolling-cap usage, kill-switch
  state, Stellar Expert links, and audit-chain replay verification on one
  screen. Read-only by default; the owner kill-switch button only works when
  the server runs with `CONSOLE_TOKEN` set (and `set_paused` is owner-only
  on-chain regardless).
- **Off-chain policy** (`sdk/policy.mjs`): drift band (target 50% USDC share
  ±10pts, rebalance back to target, dust floor) and x402/MPP fee cap
  ($0.05 absolute and ≤10% of expected revenue). Defense in depth — the
  vault contract stays the hard enforcer if this layer is bypassed.
- **LLM proposer** (`sdk/proposer.mjs`): GLM-4.7-Flash (Z.ai, `ZAI_API_KEY`
  env) only *proposes* one JSON action; `evaluateProposal` gates it before
  any transaction, and the vault enforces invariants on-chain. Without a
  key, or on provider error/429, a deterministic rule-based proposer takes
  over, so the cycle never depends on LLM availability.
- **SDK** (`sdk/index.mjs`): thin re-export of the policy gates + proposer.

## License

MIT
