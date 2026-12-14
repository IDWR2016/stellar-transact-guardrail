# EVIDENCE — Spike 14 Dec 2026 (testnet, all LIVE unless labelled)

Re-verify everything: `npm run verify:live` (RPC re-check, PASS/FAIL + links).

## Contracts

- **Policy Vault:** `CCO3SC6FLVRHV5ZCXCWIUVRCQIUK5GSZWRBBSG2EKBVCKCJHC45QHOWP`
  ([Stellar Expert](https://stellar.expert/explorer/testnet/contract/CCO3SC6FLVRHV5ZCXCWIUVRCQIUK5GSZWRBBSG2EKBVCKCJHC45QHOWP))
  owner `GDCKBPOINQJWYHJN2HGGLL572PR7RL5WLSBCUKZJPGSTE4XBHSED3XWN` (treasury),
  agent `GBQGJ5VKQQHD6M53CRLNVIMDCTWJVNUDMU3GN7HZ7J53JUYDO5YGCBAP`,
  allowlisted payee `GCIMQ4GR7SRGJQTAXVPZ7DIYGNXX654JVRYQCQXZT5ZPJ54YXOPW6T56`,
  per-tx cap 50 XLM, rolling-24h cap 80 XLM, reserve floor 100 XLM (native SAC
  `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`), expiry +14 days.
- **Mini AMM (fallback router):** `CBANIQDBAVFFKPEIWQHHN4KQFZV4IMUJZFYIUUI6XYJAN3SV6KFRO4UN`
  ([Stellar Expert](https://stellar.expert/explorer/testnet/contract/CBANIQDBAVFFKPEIWQHHN4KQFZV4IMUJZFYIUUI6XYJAN3SV6KFRO4UN))
- **USDC SAC (testnet):** `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
  (derived via SDK from issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, matches Circle testnet USDC)
- **Soroswap testnet router** `CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD`:
  instance ledger entry verified live via RPC `getLedgerEntries` (ledger 6248297).
  LIVE as a contract; vault→Soroswap adapter **not yet built** (interface differs
  from our router interface) — rebalance tonight used the mini-AMM fallback.

## Transactions

| Claim | Tx | Status |
|---|---|---|
| Vault wasm upload | [afd4d9e37bef…](https://stellar.expert/explorer/testnet/tx/afd4d9e37befc666af9a18145578cd5054cafb44225d9ef98d4a14603b578278) | SUCCESS |
| Vault deploy `CCO3SC6FLVRHV5ZCXCWIUVRCQIUK5GSZWRBBSG2EKBVCKCJHC45QHOWP` | [923ac7dc784c…](https://stellar.expert/explorer/testnet/tx/923ac7dc784c3964d0c01e29b9d501d900b2e7f2df01d51e5d290b90c044a4fa) | SUCCESS |
| Vault initialize (per-tx cap 50 XLM, rolling 80 XLM, floor 100 XLM, expiry +14d) | [6677c384750d…](https://stellar.expert/explorer/testnet/tx/6677c384750d6e0377c0fd4b357cc1dec7381e577697bd291764961f6ed972d0) | SUCCESS |
| Fund vault 200 XLM (native SAC transfer) | [97834fe95376…](https://stellar.expert/explorer/testnet/tx/97834fe953764fced46508489c581b67eb1d88f136de5489c6a6c08c94c89aa4) | SUCCESS |
| ALLOW spend 5 XLM to allowlisted payee | [43b092c7b64c…](https://stellar.expert/explorer/testnet/tx/43b092c7b64ce02f16eeea22ddd5d9c06cd1cc062cc3c42d8725e67b9337ade0) | SUCCESS |
| ROGUE over-cap 100 XLM direct to vault → Error(Contract, #7) CapExceeded | [446e58585b3d…](https://stellar.expert/explorer/testnet/tx/446e58585b3d1b147c1b7437f902bdb3f85e9d56a59b77398987136b485c339b) | FAILED on ledger |
| ROGUE non-allowlisted payee → #6 NotAllowlisted | [2044b66be242…](https://stellar.expert/explorer/testnet/tx/2044b66be2423139d1c06dd8226db1a5b96680f953f675af50306a46cf1d510c) | FAILED on ledger |
| Kill-switch pause (owner) | [56122640633d…](https://stellar.expert/explorer/testnet/tx/56122640633d83bdbe880e8a01c2c5280d2cb850e06eaac07ed1d67341cc59de) | SUCCESS |
| Spend while paused → #4 Paused | [3a41d9023b62…](https://stellar.expert/explorer/testnet/tx/3a41d9023b62d9687f7c49966c14a90d70eaac13034d1687c8a8810ec6dcfe34) | FAILED on ledger |
| Unpause (owner) | [718a3852e4d9…](https://stellar.expert/explorer/testnet/tx/718a3852e4d92dba457b28e113f30a3cc1fa53428ea371ff52b368c4b4f068fe) | SUCCESS |
| Anchor audit root `25019f8c420565f70e286bac15a9768ac85537723c83fd94153024c867f99f53` | [524f4a3dfb6a…](https://stellar.expert/explorer/testnet/tx/524f4a3dfb6a805da9a7323b4341c50591b01875ae592662ab0b4d22038a5503) | SUCCESS |
| Mini-AMM deploy `CBANIQDBAVFFKPEIWQHHN4KQFZV4IMUJZFYIUUI6XYJAN3SV6KFRO4UN` | [dbb7b29f7a83…](https://stellar.expert/explorer/testnet/tx/dbb7b29f7a83922a862cee68a24636909bc486adb0ffcd384c0f8014013dcaa0) | SUCCESS |
| Buy 20 USDC via SDEX path payment (seed top-up) | [7971734886fc…](https://stellar.expert/explorer/testnet/tx/7971734886fcbcc844cab6f9ffb23cc28b66d9e23d107a598503fb71d27a21e0) | SUCCESS |
| AMM seed 20 XLM / 8 USDC | [c1bd31bcc61e…](https://stellar.expert/explorer/testnet/tx/c1bd31bcc61e4a2416742a53612e054d628f162e2eb4292897137a2074e69bbe) | SUCCESS |
| Set approved router = mini-AMM | [b6246b30f078…](https://stellar.expert/explorer/testnet/tx/b6246b30f07839cff803f86055c1684bfacc6c6c3c8f459ef24385b7df81c14c) | SUCCESS |
| Atomic rebalance 10 XLM → 2.6613279 USDC, min_out 2.5 enforced by balance delta | [951d86d035a3…](https://stellar.expert/explorer/testnet/tx/951d86d035a3ca8f7d057ba4a2714be85604abafc81feae6de4ff8662281be5d) | SUCCESS |
| x402 earn settlement $0.01 USDC into vault | [aee4e7d153a8…](https://stellar.expert/explorer/testnet/tx/aee4e7d153a820d8a524e90225c404c8da482f4a2fe3ef01e59eb81d0018dc35) | SUCCESS |
| MPP charge settlement 0.01 USDC to payee | [f2a0aff9922f…](https://stellar.expert/explorer/testnet/tx/f2a0aff9922f940112ced5696a55188cdc453cbcc53df461189f83dc99be4240) | SUCCESS |

ROGUE transactions were submitted for real (not simulation-only): they landed
as FAILED transactions, fee paid, state unchanged — the vault reverted them.

## x402 Earn — LIVE

Facilitator `https://www.x402.org/facilitator` `/supported` lists
`stellar:testnet` exact with `areFeesSponsored: true`. Endpoint
`GET /signal` ($0.01, payTo = vault contract): unpaid → `402` +
`PAYMENT-REQUIRED`; paying client → `200`, settlement tx above, vault USDC
2.6613279 → 2.6713279 (+0.01 exactly). Buyer was the agent-1 test wallet
standing in for an external buyer. Honest note: the first attempt got a
facilitator verify timeout (502 after 90 s); the retry settled.

## MPP Spend — LIVE handshake, vault-gating NOT yet

`@stellar/mpp@0.7.1` charge mode: unpaid → `402` + `WWW-Authenticate: Payment
… method="stellar" intent="charge"`; client paid 0.01 USDC → `200` + receipt
(tx above), recipient 0 → 0.01 USDC. Payer was the agent wallet **directly**;
routing payment through `vault.spend` (push mode: client broadcasts, sends
tx hash for server verification) is the next gate experiment.
SDK note: `@stellar/mpp@0.7.1` peer-requires `@stellar/stellar-sdk ^15.1.0`
and its client breaks on SDK 17 XDR API; it runs isolated in `mpp-spike/`
with SDK 15.1.0 (plus a fetch adapter for axios behind this VM's proxy).

## Unit tests

`cargo test`: **13/13 pass** — policy-vault 11 (allow, cap, allowlist, rolling,
floor, pause/unpause, expiry, unauthorized agent, unauthorized pause,
unapproved router, audit anchor) + mini-amm 2 (seed/swap math, min_out revert).

## Final vault state after spike

185 XLM + 2.6713279 USDC; spent-in-window 15 XLM of 80 rolling cap;
not paused; router = mini-AMM; audit_count = 1.

## Not yet (honest)

- Vault→Soroswap router adapter (router contract live, adapter unbuilt)
- MPP spend routed through `vault.spend`; x402 fee-cap policy; hash-chained
  audit log + replay; LLM proposer; 1-screen console; SDK package
- ⚠️ **Testnet reset scheduled 16 Dec 2026** (per DeFindex docs): contracts,
  balances and tx history will be wiped — redeploy + re-run spike after reset
  and refresh this file before judging.
