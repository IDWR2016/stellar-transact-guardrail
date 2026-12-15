// MPP Charge, vault-gated (push mode).
//
// Why not the stock @stellar/mpp server? Verified in @stellar/mpp@0.7.1
// source (dist/charge/server/Charge.js, verifyTokenTransfer): push-mode
// verification requires the top-level operation to be a SEP-41
// `transfer(from = credential source, to = recipient, amount)` on the
// currency contract. A payment routed through `vault.spend(...)` has the
// vault as top-level contract and the transfer nested one level deeper, so
// the stock verifier rejects it — by design it only understands an EOA
// payer holding spendable balance, which is exactly the bypass this
// project removes (agent holds gas only; treasury lives in the vault).
//
// So the merchant here speaks the same wire format (402 +
// WWW-Authenticate: Payment challenge; Authorization: Payment credential
// with payload {type:"signedHash", hash, sourceSignature}, signature over
// "{challengeId}:{hash}") but verifies vault-aware:
//   1. tx is SUCCESS on testnet and fresh,
//   2. envelope is exactly one invoke of vault.spend(agent, currency,
//      recipient, amount) — the vault contract itself enforced allowlist,
//      caps, floor, pause and expiry before moving funds,
//   3. sourceSignature proves the agent session key authorized this hash
//      for this challenge,
//   4. hash not replayed.
// The challenge advertises the extension in methodDetails:
//   { credentialTypes: ["signedHash"], network: "stellar:testnet",
//     vault: "<vault contract id>" }
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import { invoke, invokeExpectRevert, server, addr, i128 } from './lib.mjs';

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

export function createMppMerchant({ vaultId, recipient, currency, agentPub, priceStroops, description }) {
  const challenges = new Map(); // id -> {amount, expires}
  const settledHashes = new Set();
  const stats = { challengesIssued: 0, settled: 0, rejected: [] };

  const httpServer = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (!auth) {
      const id = randomBytes(24).toString('base64url');
      const expires = new Date(Date.now() + 5 * 60_000).toISOString();
      challenges.set(id, { amount: priceStroops, expires });
      stats.challengesIssued++;
      const request = b64url({
        amount: priceStroops.toString(),
        currency,
        methodDetails: { credentialTypes: ['signedHash'], network: 'stellar:testnet', vault: vaultId },
        recipient,
      });
      res.writeHead(402, {
        'www-authenticate': `Payment id="${id}", realm="127.0.0.1", method="stellar", intent="charge", request="${request}", description="${description}", expires="${expires}"`,
        'content-type': 'application/json',
      });
      res.end(JSON.stringify({ error: 'payment required' }));
      return;
    }
    try {
      const credential = JSON.parse(Buffer.from(auth.replace(/^Payment\s+/i, ''), 'base64url').toString());
      const { challenge, payload, source } = credential;
      const known = challenges.get(challenge.id);
      if (!known) throw new Error('unknown challenge id');
      if (Date.now() > Date.parse(known.expires)) throw new Error('challenge expired');
      if (payload.type !== 'signedHash') throw new Error(`unsupported credential type ${payload.type}`);
      const hash = payload.hash.toLowerCase();
      if (settledHashes.has(hash)) throw new Error('replay: hash already settled');
      if (source !== `did:pkh:stellar:testnet:${agentPub}`) throw new Error('credential source is not the agent session key');
      const binding = Buffer.from(`${challenge.id}:${hash}`);
      const sig = Buffer.from(payload.sourceSignature, 'hex');
      if (!Keypair.fromPublicKey(agentPub).verify(binding, sig)) throw new Error('sourceSignature invalid');

      const txRes = await server.getTransaction(hash);
      if (txRes.status !== 'SUCCESS') throw new Error(`tx status ${txRes.status}`);
      // stellar-sdk 17 XDR objects serialize to a plain JSON shape:
      // {tx:{tx:{operations:[{body:{invoke_host_function:{host_function:
      // {invoke_contract:{contract_address, function_name, args}}}}}]}}}
      const envelope = typeof txRes.envelopeXdr === 'string'
        ? xdr.TransactionEnvelope.fromXDR(txRes.envelopeXdr, 'base64')
        : txRes.envelopeXdr;
      const parsed = JSON.parse(JSON.stringify(envelope));
      const ops = parsed.tx.tx.operations;
      if (ops.length !== 1) throw new Error(`expected 1 operation, got ${ops.length}`);
      const invokeArgs = ops[0].body.invoke_host_function.host_function.invoke_contract;
      const contract = invokeArgs.contract_address;
      const fn = invokeArgs.function_name;
      const args = invokeArgs.args.map((a) => a.address ?? a.i128 ?? a);
      const [caller, token, to, amount] = args;
      if (contract !== vaultId || fn !== 'spend') throw new Error(`not a vault.spend: ${contract}.${fn}`);
      if (caller !== agentPub) throw new Error('vault.spend caller is not the agent');
      if (token !== currency) throw new Error('vault.spend token mismatch');
      if (to !== recipient) throw new Error('vault.spend recipient mismatch');
      if (BigInt(amount) !== known.amount) throw new Error(`amount ${amount} != challenge ${known.amount}`);

      settledHashes.add(hash);
      challenges.delete(challenge.id);
      stats.settled++;
      const receipt = Buffer.from(JSON.stringify({
        method: 'stellar', reference: hash, status: 'success', timestamp: new Date().toISOString(),
      })).toString('base64');
      res.writeHead(200, { 'payment-receipt': receipt, 'content-type': 'application/json' });
      res.end(JSON.stringify({ tick: 'XLM/USDC vault-gated', note: 'paid via vault.spend' }));
    } catch (e) {
      stats.rejected.push(String(e.message ?? e));
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(e.message ?? e) }));
    }
  });
  return { httpServer, stats };
}

function parseChallenge(header) {
  const fields = {};
  for (const m of header.matchAll(/(\w+)="([^"]*)"/g)) fields[m[1]] = m[2];
  fields.request = JSON.parse(Buffer.from(fields.request, 'base64url').toString());
  return fields;
}

/**
 * Agent-side MPP client: fetch -> 402 challenge -> pay by calling
 * vault.spend (agent signs, vault funds move, caps enforced on-chain) ->
 * present signedHash credential. If the vault reverts (e.g. over-cap), the
 * rogue attempt is still submitted so the FAILED tx lands on ledger as
 * evidence, and the merchant never issues a receipt.
 */
export async function payMppViaVault({ url, agentKp, vaultId, currency }) {
  const unpaid = await fetch(url);
  const wwwAuth = unpaid.headers.get('www-authenticate');
  if (unpaid.status !== 402 || !wwwAuth) throw new Error(`expected 402 challenge, got ${unpaid.status}`);
  const challenge = parseChallenge(wwwAuth);
  const { amount, recipient, methodDetails } = challenge.request;
  if (methodDetails.vault !== vaultId) throw new Error('challenge does not name our vault');
  const amountStroops = BigInt(amount);
  const spendArgs = [addr(agentKp.publicKey()), addr(currency), addr(recipient), i128(amountStroops)];

  let txHash;
  try {
    ({ hash: txHash } = await invoke(agentKp, vaultId, 'spend', spendArgs));
  } catch (e) {
    // Vault refused (simulation revert). Land the rogue attempt on ledger.
    const probe = { method: 'spend', args: [addr(agentKp.publicKey()), addr(currency), addr(recipient), i128(1n)] };
    const rogue = await invokeExpectRevert(agentKp, vaultId, 'spend', spendArgs, probe);
    return { ok: false, challenge, rogue, simError: String(e.message ?? e) };
  }

  const sourceSignature = Buffer.from(
    agentKp.sign(Buffer.from(`${challenge.id}:${txHash.toLowerCase()}`)),
  ).toString('hex');
  const credential = b64url({
    challenge: { id: challenge.id, realm: challenge.realm, method: 'stellar', intent: 'charge', request: challenge.request, expires: challenge.expires },
    payload: { type: 'signedHash', hash: txHash, sourceSignature },
    source: `did:pkh:stellar:testnet:${agentKp.publicKey()}`,
  });
  const paid = await fetch(url, { headers: { authorization: `Payment ${credential}` } });
  const body = await paid.text();
  return {
    ok: paid.status === 200,
    challenge,
    txHash,
    paidStatus: paid.status,
    body,
    receipt: paid.headers.get('payment-receipt'),
  };
}
