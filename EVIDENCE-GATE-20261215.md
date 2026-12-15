# EVIDENCE — Gate 15 Dec 2026 (testnet, all LIVE)

Closes the four gaps the 14 Dec spike left open. Re-verify everything:
`npm run verify:live` (includes these checks) and
`node scripts/audit-log.mjs replay`.

Vault v2 `CBFRCPOWSJAMEABYA6HCUQXQHL7E6A2ZUFYPOYQCV5ZMJZUWT7YI2XZC`
([Stellar Expert](https://stellar.expert/explorer/testnet/contract/CBFRCPOWSJAMEABYA6HCUQXQHL7E6A2ZUFYPOYQCV5ZMJZUWT7YI2XZC))
adds `rebalance_via_soroswap` + owner-only `owner_withdraw` to the v1 vault.
Same policy: per-tx cap 50, rolling-24h cap 80, reserve floor 100 XLM,
allowlisted payee `GCIMQ4GR7SRGJQTAXVPZ7DIYGNXX654JVRYQCQXZT5ZPJ54YXOPW6T56`,
router = Soroswap testnet router from init. Unit tests: 15/15
(policy-vault 13 incl. mock-Soroswap rebalance + owner-withdraw auth,
mini-amm 2).

## 1. MPP Charge through vault.spend — agent holds gas only

Agent's spendable USDC (9.98) swept into the vault first
([6b5d632c…](https://stellar.expert/explorer/testnet/tx/6b5d632cffcbae4acd4d5ee6220178a4dc83b8bd7fd424d4055979cb59c1bcf1));
agent USDC balance is 0 from then on — there is no EOA balance to bypass
the vault with.

Merchant issues an MPP charge challenge (402 + `WWW-Authenticate: Payment
… method="stellar" intent="charge"`, request advertises
`methodDetails.vault`), agent pays by calling `vault.spend`, presents a
`signedHash` credential (signature over `{challengeId}:{hash}`), merchant
verifies the envelope is exactly `vault.spend(agent, USDC, recipient,
amount)` and the tx is SUCCESS:

- ALLOW 0.01 USDC: [1ff59bcc…](https://stellar.expert/explorer/testnet/tx/1ff59bcc1f67d1b4c2dca16384ef75cc60a4613d47663d9b095474b9d5f6f1e1)
  SUCCESS, merchant 200 + `Payment-Receipt`, payee +0.01, vault −0.01,
  agent USDC 0 before and after.
- ROGUE: merchant charges 60 USDC (> 50 per-tx cap). Vault reverts
  `Error(Contract, #7) CapExceeded`; the attempt lands on ledger as a real
  FAILED tx [83a5fb66…](https://stellar.expert/explorer/testnet/tx/83a5fb66d35bb3c414c400d715b2e0d86fb5467c1dd2d2a2cb9e7a8528aad434),
  merchant settles nothing.

Honest finding: the stock `@stellar/mpp@0.7.1` server verifier
(`verifyTokenTransfer`) requires the top-level op to be a SEP-41
`transfer` from the credential source, so it rejects any vault-routed
payment by construction. `scripts/mpp-vault.mjs` keeps the MPP wire
format and adds the vault-aware verification above; this is the
extension a policy-vault payer needs from MPP.

Debug note: two extra 0.01 USDC vault spends reached the payee while the
merchant verifier was being fixed for the stellar-sdk 17 XDR shape
(one is [c3ffd571…](https://stellar.expert/explorer/testnet/tx/c3ffd57179e57b3f103c3dc4b692a169c32e67aaea763da99563ea13c2a61fca));
funds moved correctly, only the receipt was withheld.

## 2. Soroswap adapter — real router, min_out enforced twice

`rebalance_via_soroswap` calls the Soroswap testnet router
`CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD`
`swap_exact_tokens_for_tokens`, pre-authorizing exactly one
`transfer(vault → pair CCBX3NZT…, amount_in)` (the router pulls from `to`
into the first pair), and re-verifies `min_out` against the vault's
token_out balance delta. Mini-AMM is now fallback only.

- Quote `router_get_amounts_out`: 10 XLM → 5.8883795 USDC;
  min_out set to 98% of quote (5.7706119).
- Rebalance tx [108104e4…](https://stellar.expert/explorer/testnet/tx/108104e46aec5a1daf18bf3e26f50c27635ebfff153a61ab2c181f5eb2af1a76)
  SUCCESS, received exactly 5.8883795 USDC.

## 3. x402 buyer separate from agent

Fresh buyer wallet `GAP6F4Y5VCLCJNBBWKVNOO3EAYB3Z6LLIER465KX42MPTKEXDKAO6ZD7`
(friendbot-funded, own trustline, bought its own 1 USDC on SDEX) — not the
agent session key, not the treasury. Unpaid → 402; paid → 200, settlement
[f5b4cd22…](https://stellar.expert/explorer/testnet/tx/f5b4cd22eff6d488d989ec1acbae814dfaf8ee0d35568664835d6942b439bde6),
vault +0.01 USDC, buyer −0.01. (First attempt hit a facilitator fetch
failure, retry settled — same flakiness as the spike.)

## 4. Hash-chained audit log + replay vs on-chain root

`evidence/audit-log.jsonl`: 4 entries (Soroswap ALLOW, MPP ALLOW, MPP
DENY over-cap, x402 ALLOW), each committing to the previous hash. Head
root `97bcb48c9311de0e43ea56633e36f3fc4ad78b3b4658eeb0e597d30c99f77db5`
anchored via `anchor_audit_root`
([6fbac9bb…](https://stellar.expert/explorer/testnet/tx/6fbac9bb33fcc4228355156e162bd38505e041e8d1f1f817c9d98ff788ed3b63)).
`node scripts/audit-log.mjs replay` recomputes the chain from genesis;
`verify:live` compares the replayed head to `vault.audit_root` on-chain:
match.

## Final vault v2 state

190 XLM + 20.8483795 USDC; spent-in-window 10.03 (cap 80); not paused;
router = Soroswap; audit_count = 1; agent USDC = 0.

## Not yet (honest)

- 1-screen console, LLM proposer, SDK package, video — next gates.
- Caps are denominated in raw stroops across tokens (a 60 USDC charge
  trips the 50 cap); per-token caps are a design item before mainnet.
- Testnet reset risk (docs conflict: 16 Dec vs "no more resets in 2026"):
  re-check/redeploy 17 Dec as insurance; `scripts/gate-20261215.mjs` is
  checkpointed and re-runnable.
