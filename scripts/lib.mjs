// Shared helpers: key derivation (secrets never leave memory), RPC invoke.
import { createHmac, pbkdf2Sync, createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  Keypair, Networks, TransactionBuilder, Operation, Asset, Contract,
  Address, nativeToScVal, scValToNative, rpc, xdr,
} from '@stellar/stellar-sdk';

export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const PASSPHRASE = Networks.TESTNET;
export const server = new rpc.Server(RPC_URL);

export const EXPECTED = {
  'agent-1': 'GBQGJ5VKQQHD6M53CRLNVIMDCTWJVNUDMU3GN7HZ7J53JUYDO5YGCBAP',
  treasury: 'GDCKBPOINQJWYHJN2HGGLL572PR7RL5WLSBCUKZJPGSTE4XBHSED3XWN',
};
export const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const XLM_SAC = Asset.native().contractId(PASSPHRASE);
export const USDC_SAC = new Asset('USDC', USDC_ISSUER).contractId(PASSPHRASE);

// SLIP-0010 ed25519 derivation m/44'/148'/<index>' from a BIP39 mnemonic.
function slip10(seed, path) {
  let I = createHmac('sha512', 'ed25519 seed').update(seed).digest();
  let key = I.subarray(0, 32), chain = I.subarray(32);
  for (const idx of path) {
    const data = Buffer.alloc(37);
    data[0] = 0;
    key.copy(data, 1);
    data.writeUInt32BE(idx + 0x80000000, 33);
    I = createHmac('sha512', chain).update(data).digest();
    key = I.subarray(0, 32); chain = I.subarray(32);
  }
  return key;
}

export function loadKeypair(alias, index = 0) {
  const toml = readFileSync(`${homedir()}/.config/stellar/identity/${alias}.toml`, 'utf8');
  const m = toml.match(/seed_phrase\s*=\s*"([^"]+)"/);
  if (!m) throw new Error(`seed_phrase not found for ${alias}`);
  const seed = pbkdf2Sync(m[1].normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512');
  const raw = slip10(seed, [44, 148, index]);
  const kp = Keypair.fromRawEd25519Seed(raw);
  if (index === 0 && EXPECTED[alias] && kp.publicKey() !== EXPECTED[alias]) {
    throw new Error(`STOP: derived public key for ${alias} does not match expected address`);
  }
  return kp;
}

const STATE_PATH = new URL('../evidence/state.json', import.meta.url).pathname;
export function loadState() {
  return existsSync(STATE_PATH) ? JSON.parse(readFileSync(STATE_PATH, 'utf8')) : {};
}
export function saveState(state) {
  mkdirSync(new URL('../evidence/', import.meta.url).pathname, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
}

export const addr = (s) => nativeToScVal(s, { type: 'address' });
export const i128 = (n) => nativeToScVal(BigInt(n), { type: 'i128' });
export const u64 = (n) => nativeToScVal(BigInt(n), { type: 'u64' });
export const bool = (b) => nativeToScVal(b, { type: 'bool' });
export const vecAddr = (arr) => xdr.ScVal.scvVec(arr.map((a) => addr(a)));
export const optAddr = (s) => (s ? addr(s) : xdr.ScVal.scvVoid());
export const bytes32 = (hex) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));

async function poll(hash) {
  for (let i = 0; i < 60; i++) {
    const res = await server.getTransaction(hash);
    if (res.status !== 'NOT_FOUND') return res;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`tx ${hash} not found after polling`);
}

function returnValue(res) {
  if (res.returnValue) return scValToNative(res.returnValue);
  return null;
}

/** Simulate + submit a contract call. Throws with simulation error if it would revert. */
export async function invoke(sourceKp, contractId, method, args) {
  const account = await server.getAccount(sourceKp.publicKey());
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const err = new Error(`simulation error: ${sim.error}`);
    err.simulation = sim;
    throw err;
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(sourceKp);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`send error: ${JSON.stringify(sent.errorResult)}`);
  const res = await poll(sent.hash);
  if (res.status !== 'SUCCESS') throw new Error(`tx ${sent.hash} status ${res.status}`);
  return { hash: sent.hash, returnValue: returnValue(res), ledger: res.ledger };
}

/** Read-only simulate, returns native value. */
export async function read(sourcePub, contractId, method, args = []) {
  const account = await server.getAccount(sourcePub);
  const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`read ${method}: ${sim.error}`);
  return scValToNative(sim.result.retval);
}

/**
 * Submit a call that simulation says will revert, so the failure lands on
 * ledger as a real FAILED transaction (rogue-agent evidence). Uses the
 * simulation's resource footprint; fee covers inclusion.
 */
export async function invokeExpectRevert(sourceKp, contractId, method, args, probe) {
  const account = await server.getAccount(sourceKp.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(contract.call(method, ...args))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationError(sim)) {
    throw new Error(`expected simulation revert for ${method}, but it simulated OK`);
  }
  const simError = sim.error;
  // Error simulations carry no footprint in this SDK. Borrow the footprint
  // from a probe call that touches the same storage, and build a
  // source-account auth entry for the rogue invocation itself.
  const probeTx = new TransactionBuilder(await server.getAccount(sourceKp.publicKey()),
    { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(contract.call(probe.method, ...probe.args))
    .setTimeout(120)
    .build();
  const probeSim = await server.simulateTransaction(probeTx);
  if (rpc.Api.isSimulationError(probeSim)) throw new Error(`probe sim failed: ${probeSim.error}`);
  const sorobanData = probeSim.transactionData.build();
  sorobanData.resourceFee = 4000000n;
  const authEntry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contractId).toScAddress(),
          functionName: method,
          args,
        })),
      subInvocations: [],
    }),
  });
  const account2 = await server.getAccount(sourceKp.publicKey());
  const op = Operation.invokeContractFunction({
    contract: contractId,
    function: method,
    args,
    auth: [authEntry],
  });
  const tx2 = new TransactionBuilder(account2, { fee: '5000000', networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setSorobanData(sorobanData)
    .setTimeout(120)
    .build();
  tx2.sign(sourceKp);
  const sent = await server.sendTransaction(tx2);
  if (sent.status === 'ERROR') {
    return { hash: sent.hash ?? null, status: 'SEND_ERROR', simError, errorResult: String(sent.errorResult?.toXDR?.('base64') ?? '') };
  }
  const res = await poll(sent.hash);
  let diagnostic = '';
  try {
    diagnostic = (res.diagnosticEventsXdr ?? []).map((e) => JSON.stringify(scValToNative(e.event().body().v0().data()))).join(' | ');
  } catch { /* diagnostic best-effort */ }
  return { hash: sent.hash, status: res.status, ledger: res.ledger, simError, diagnostic };
}

/** Classic (non-Soroban) transaction: createAccount, payment, changeTrust... */
export async function classicTx(sourceKp, buildOps) {
  const account = await server.getAccount(sourceKp.publicKey());
  const builder = new TransactionBuilder(account, { fee: '1000', networkPassphrase: PASSPHRASE });
  buildOps(builder);
  const tx = builder.setTimeout(120).build();
  tx.sign(sourceKp);
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`classic send error: ${JSON.stringify(sent.errorResult)}`);
  const res = await poll(sent.hash);
  if (res.status !== 'SUCCESS') throw new Error(`classic tx ${sent.hash} status ${res.status}`);
  return { hash: sent.hash, ledger: res.ledger };
}

export async function deployWasm(sourceKp, wasmPath) {
  const wasm = readFileSync(wasmPath);
  const account = await server.getAccount(sourceKp.publicKey());
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(Operation.uploadContractWasm({ wasm }))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`upload sim: ${sim.error}`);
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(sourceKp);
  const sent = await server.sendTransaction(prepared);
  const res = await poll(sent.hash);
  if (res.status !== 'SUCCESS') throw new Error(`upload tx ${sent.hash} ${res.status}`);
  const wasmHash = Buffer.from(returnValue(res)).toString('hex');
  return { hash: sent.hash, wasmHash, sha256: createHash('sha256').update(wasm).digest('hex') };
}

export async function createContract(sourceKp, wasmHashHex) {
  const account = await server.getAccount(sourceKp.publicKey());
  const salt = createHash('sha256').update(`${sourceKp.publicKey()}:${wasmHashHex}:${Date.now()}`).digest();
  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: PASSPHRASE })
    .addOperation(Operation.createCustomContract({
      address: Address.fromString(sourceKp.publicKey()),
      wasmHash: Buffer.from(wasmHashHex, 'hex'),
      salt,
    }))
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`create sim: ${sim.error}`);
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(sourceKp);
  const sent = await server.sendTransaction(prepared);
  const res = await poll(sent.hash);
  if (res.status !== 'SUCCESS') throw new Error(`create tx ${sent.hash} ${res.status}`);
  return { hash: sent.hash, contractId: returnValue(res) };
}

export const expertTx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
export const expertContract = (c) => `https://stellar.expert/explorer/testnet/contract/${c}`;
