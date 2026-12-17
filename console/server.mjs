// One-screen console: live vault balance/caps/kill-switch/audit verification.
//   node console/server.mjs            -> http://localhost:8787 (read-only)
//   CONSOLE_TOKEN=... node console/server.mjs  -> enables owner kill-switch
// Kill-switch signs with the treasury identity (owner-only on-chain anyway);
// without CONSOLE_TOKEN the pause endpoint is disabled entirely.
import express from 'express';
import { readFileSync } from 'node:fs';
import { loadState, read, addr, invoke, bool, loadKeypair, XLM_SAC, USDC_SAC, expertContract } from '../scripts/lib.mjs';
import { verifyAuditLog } from '../scripts/audit-log.mjs';
import { evaluateDrift, DEFAULT_POLICY } from '../sdk/policy.mjs';

const app = express();
app.use(express.json());
const state = loadState();
const gate = JSON.parse(readFileSync(new URL('../evidence/gate-state.json', import.meta.url), 'utf8'));
const VAULT2 = gate.vaultV2.contractId;
const OWNER = state.accounts.owner;
const toHuman = (stroops) => Number(stroops) / 1e7;

app.get('/', (_req, res) => res.sendFile(new URL('./index.html', import.meta.url).pathname));

app.get('/api/status', async (_req, res) => {
  try {
    const [cfg, spent, xlm, usdc, agentUsdc, root] = await Promise.all([
      read(OWNER, VAULT2, 'get_config'),
      read(OWNER, VAULT2, 'spent_in_window'),
      read(OWNER, XLM_SAC, 'balance', [addr(VAULT2)]),
      read(OWNER, USDC_SAC, 'balance', [addr(VAULT2)]),
      read(OWNER, USDC_SAC, 'balance', [addr(gate.accounts.agent)]),
      read(OWNER, VAULT2, 'audit_root'),
    ]);
    const replay = verifyAuditLog();
    const onChainRoot = Buffer.from(root).toString('hex');
    // Indicative price only for the drift widget; rebalance execution always
    // re-quotes the router and enforces min_out on-chain.
    const xlmPriceUsd = Number(process.env.XLM_PRICE_USD ?? 0.12);
    res.json({
      updatedAt: new Date().toISOString(),
      killSwitchEnabled: Boolean(process.env.CONSOLE_TOKEN),
      agentUsdc: toHuman(agentUsdc),
      vaultV2: {
        contractId: VAULT2, expert: expertContract(VAULT2),
        xlm: toHuman(xlm), usdc: toHuman(usdc),
        paused: cfg.paused, router: cfg.router,
        perTxCap: toHuman(cfg.per_tx_cap), rollingCap: toHuman(cfg.rolling_cap),
        spentWindow: toHuman(spent), floorXlm: toHuman(cfg.min_reserve_floor),
        expiryLedger: Number(cfg.expiry ?? 0),
      },
      audit: { count: replay.count, root: replay.root, replayOk: replay.ok, rootMatches: replay.root === onChainRoot },
      policy: {
        targetUsdcShare: DEFAULT_POLICY.targetUsdcShare, driftBand: DEFAULT_POLICY.driftBand,
        x402CapUsd: DEFAULT_POLICY.x402.maxFeeUsd,
        drift: evaluateDrift({ xlm: toHuman(xlm), usdc: toHuman(usdc), xlmPriceUsd }),
      },
    });
  } catch (err) {
    res.status(502).json({ error: String(err.message ?? err) });
  }
});

app.post('/api/pause', async (req, res) => {
  if (!process.env.CONSOLE_TOKEN) return res.status(403).json({ error: 'kill-switch disabled: set CONSOLE_TOKEN' });
  if (req.get('x-console-token') !== process.env.CONSOLE_TOKEN) return res.status(401).json({ error: 'bad console token' });
  try {
    const ownerKp = loadKeypair('treasury');
    const { hash } = await invoke(ownerKp, VAULT2, 'set_paused', [bool(Boolean(req.body.paused))]);
    res.json({ paused: Boolean(req.body.paused), tx: hash });
  } catch (err) {
    res.status(502).json({ error: String(err.message ?? err) });
  }
});

const port = Number(process.env.PORT ?? 8787);
app.listen(port, () => console.log(`vault console http://localhost:${port} (kill-switch ${process.env.CONSOLE_TOKEN ? 'enabled' : 'read-only'})`));
