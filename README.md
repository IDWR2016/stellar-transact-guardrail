# Stellar Transact + Guardrail

An autonomous agent that trades its own Stellar treasury under published on-chain guardrails — and proves every action with a transaction hash.

Built for **Stellar Hacks: Full Orbit** on DoraHacks ($10,000 in XLM, top 10 win).

- Hackathon: https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail
- Submissions: 14–29 Dec 2026 (build starts 14 Dec 23:00 WIB; only work done during the hackathon is scored)

## Concept

One agent trading its own treasury under published guardrails, proving every action with a tx hash and P&L vs buy-and-hold. Not a simulation swarm, not a read-only dashboard — a live agent with real limits.

Three design decisions (from deep research, 11 Dec 2026):

1. **Swap via SDEX path payment** (order book), NOT Soroban AMM — testnet AMM pools are empty. Path payment `StrictSend`/`StrictReceive` with mandatory `destMin`/`sendMax` is the only reliable testnet swap path. (Proven working on testnet: 10 USDC bought via path payment, 11 Dec 2026.)
2. **Guardrail = native allowance** (`approve` + `transfer-from`, cap + expiry enforced by the network) — no custom contract code as the foundation.
3. **Proof = `EVIDENCE.md`** with a stellar.expert tx hash for EVERY claim.

## Architecture (planned)

- **Price feed:** Horizon + median price aggregation across oracles.
- **Execution:** SDEX path payment swaps (XLM ⇄ USDC).
- **Guardrails:** native Stellar allowance (per-tx cap, rolling 24h cap, expiry) + policy engine (pause / resume / emergency stop).
- **Earn:** x402 signal API (pay-per-request, Soroban auth-entry signing).
- **Spend:** MPP Charge / MPP Session for micropayments.
- **Dashboard:** audit log + P&L vs buy-and-hold, built with the UI/UX Pro Max skill (React + Vite + Tailwind).
- **LLM:** Z.ai `glm-4.7-flash` (approved by owner).

## Testnet wallets (public addresses only)

| Alias | Address |
|---|---|
| agent-1 | `GBQGJ5VKQQHD6M53CRLNVIMDCTWJVNUDMU3GN7HZ7J53JUYDO5YGCBAP` |
| treasury | `GDCKBPOINQJWYHJN2HGGLL572PR7RL5WLSBCUKZJPGSTE4XBHSED3XWN` |

Testnet only. No mainnet, no real funds. Secret keys are never stored in this repo.

## Status

- [x] Preparation (11 Dec 2026): stellar-cli 30.0.1, 2 testnet wallets funded (~10,000 XLM + 10 USDC each), x402/MPP research, repo created.
- [ ] Phase 0 (14 Dec): scaffold, wallets, repo wiring.
- [ ] Phase 1 (14–16 Dec): price feed, path-payment swap, audit log, x402 + MPP end-to-end test.
- [ ] Phase 2 (17–20 Dec): policy engine + native allowance + P&L vs buy-and-hold.
- [ ] Phase 3 (21–24 Dec): x402 signal API + MPP client + dashboard.
- [ ] Phase 4 (25–29 Dec): `EVIDENCE.md`, README + How to run, demo video (optional), submit before 29 Dec 23:00 WIB.

## How to run

_To be written during the build (14 Dec 2026 onwards)._ The agent runs on Stellar testnet with contract ID / tx hash recorded in `EVIDENCE.md`.

## License

MIT
