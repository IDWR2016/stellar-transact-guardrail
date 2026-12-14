// x402 Earn endpoint: sells a "signal" for $0.01 USDC (testnet), paid
// directly into the Policy Vault contract address — inflow lands inside the
// guardrail, not in a hot wallet. Facilitator: https://www.x402.org/facilitator
// (stellar:testnet exact, fees sponsored — verified via /supported).
import express from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactStellarScheme } from '@x402/stellar/exact/server';
import { loadState } from './lib.mjs';

export function createEarnApp(vaultId) {
  const facilitatorClient = new HTTPFacilitatorClient({ url: 'https://www.x402.org/facilitator' });
  const resourceServer = new x402ResourceServer(facilitatorClient)
    .register('stellar:testnet', new ExactStellarScheme());
  const app = express();
  app.use(paymentMiddleware({
    'GET /signal': {
      accepts: [{ scheme: 'exact', price: '$0.01', network: 'stellar:testnet', payTo: vaultId }],
      description: 'Agent treasury signal (testnet spike)',
    },
  }, resourceServer));
  app.get('/signal', (req, res) => {
    res.json({ signal: 'hold', confidence: 0.62, note: 'spike payload — real signal engine is post-spike work' });
  });
  app.get('/health', (req, res) => res.json({ ok: true, vault: vaultId }));
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const vaultId = loadState().vault.contractId;
  const port = process.env.PORT ?? 4021;
  createEarnApp(vaultId).listen(port, () => console.log(`earn endpoint on :${port}, payTo vault ${vaultId}`));
}
