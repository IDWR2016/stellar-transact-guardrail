// MPP Charge handshake proof. Runs in its own package because
// @stellar/mpp@0.7.1 peer-requires @stellar/stellar-sdk ^15.1.0 while the
// main spike uses SDK 17.5.0 (client breaks on SDK17 XDR API — verified).
import { createServer } from 'node:http';
import { createHmac, pbkdf2Sync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { Keypair } from '@stellar/stellar-sdk';
import { createRequire } from 'node:module';
const axios = createRequire(new URL('./node_modules/@stellar/stellar-sdk/package.json', import.meta.url))('axios');
// SDK15's axios transport breaks behind this VM's egress proxy (Host header
// authority mismatch); route axios through Node fetch, which is proxy-aware.
axios.defaults.adapter = async (config) => {
  const res = await fetch(config.url, {
    method: (config.method ?? 'get').toUpperCase(),
    headers: config.headers?.toJSON ? config.headers.toJSON() : config.headers,
    body: config.data ? (typeof config.data === 'string' ? config.data : JSON.stringify(config.data)) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { data, status: res.status, statusText: res.statusText, headers: Object.fromEntries(res.headers.entries()), config };
};
import { Mppx as ServerMppx, stellar as serverStellar, Store } from '@stellar/mpp/charge/server';
import { Mppx as ClientMppx, stellar as clientStellar } from '@stellar/mpp/charge/client';
import { USDC_SAC_TESTNET } from '@stellar/mpp';

function loadKeypair(alias) {
  const toml = readFileSync(`${homedir()}/.config/stellar/identity/${alias}.toml`, 'utf8');
  const mnemonic = toml.match(/seed_phrase\s*=\s*"([^"]+)"/)[1];
  const seed = pbkdf2Sync(mnemonic.normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512');
  let I = createHmac('sha512', 'ed25519 seed').update(seed).digest();
  let key = I.subarray(0, 32), chain = I.subarray(32);
  for (const idx of [44, 148, 0]) {
    const data = Buffer.alloc(37);
    key.copy(data, 1);
    data.writeUInt32BE(idx + 0x80000000, 33);
    I = createHmac('sha512', chain).update(data).digest();
    key = I.subarray(0, 32); chain = I.subarray(32);
  }
  const kp = Keypair.fromRawEd25519Seed(key);
  if (kp.publicKey() !== 'GBQGJ5VKQQHD6M53CRLNVIMDCTWJVNUDMU3GN7HZ7J53JUYDO5YGCBAP') throw new Error('key mismatch');
  return kp;
}

const state = JSON.parse(readFileSync(new URL('../evidence/state.json', import.meta.url), 'utf8'));
const recipient = state.accounts.payee;
const payer = loadKeypair('agent-1');
const usdcBalance = async (acct) => {
  const r = await fetch(`https://horizon-testnet.stellar.org/accounts/${acct}`);
  const j = await r.json();
  return j.balances.find((b) => b.asset_code === 'USDC')?.balance ?? '0';
};
const balBefore = await usdcBalance(recipient);

const mppx = ServerMppx.create({
  secretKey: 'spike-only-secret-not-for-production',
  methods: [serverStellar.charge({
    recipient, currency: USDC_SAC_TESTNET, network: 'stellar:testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org', store: Store.memory(),
  })],
});
const server = createServer(async (req, res) => {
  const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers });
  const result = await mppx.charge({ amount: '0.01', description: 'Market data tick (spike)' })(request);
  if (result.status === 402) {
    res.writeHead(402, Object.fromEntries(result.challenge.headers.entries()));
    res.end(await result.challenge.text());
    return;
  }
  const response = result.withReceipt(Response.json({ tick: 'XLM/USDC 0.418', note: 'spike payload' }));
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(await response.text());
});
await new Promise((r) => server.listen(0, r));
const url = `http://127.0.0.1:${server.address().port}/data`;
try {
  const unpaid = await fetch(url);
  const wwwAuth = unpaid.headers.get('www-authenticate');
  console.log('unpaid', unpaid.status, 'WWW-Authenticate:', !!wwwAuth, (wwwAuth ?? '').slice(0, 200));
  ClientMppx.create({ methods: [clientStellar.charge({ keypair: payer, network: 'stellar:testnet', rpcUrl: 'https://soroban-testnet.stellar.org' })] });
  const paid = await fetch(url);
  const body = await paid.text();
  const receipt = paid.headers.get('payment-receipt');
  console.log('paid', paid.status, body.slice(0, 200));
  console.log('receipt', (receipt ?? 'none').slice(0, 300));
  const balAfter = await usdcBalance(recipient);
  console.log('recipient USDC', balBefore, '->', balAfter);
  writeFileSync(new URL('../evidence/mpp.json', import.meta.url).pathname, JSON.stringify({
    protocol: 'MPP charge (draft-stellar-charge-00)', package: '@stellar/mpp@0.7.1 + @stellar/stellar-sdk@15.1.0 (isolated mpp-spike package)',
    sdkNote: '@stellar/mpp 0.7.1 client breaks on stellar-sdk 17 XDR API (toEnvelope().v1 not a function); isolated SDK15 package works',
    recipient, payer: payer.publicKey(), amount: '0.01 USDC', currency: USDC_SAC_TESTNET,
    unpaidStatus: unpaid.status, wwwAuthenticatePresent: !!wwwAuth, challenge: wwwAuth,
    paidStatus: paid.status, body, receipt,
    recipientUsdcBefore: balBefore, recipientUsdcAfter: balAfter,
    vaultGated: false,
    vaultGatedNote: 'payer was agent wallet directly; vault.spend push-mode variant is 15 Des gate work',
    at: new Date().toISOString(),
  }, null, 2));
} finally {
  server.close();
}
